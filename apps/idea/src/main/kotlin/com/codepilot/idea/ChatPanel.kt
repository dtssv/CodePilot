package com.codepilot.idea

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.intellij.codeInsight.daemon.impl.DaemonCodeAnalyzerImpl
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.ui.UIUtil
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.swing.Swing
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.event.ActionEvent
import java.io.File
import javax.swing.AbstractAction
import javax.swing.BorderFactory
import javax.swing.Box
import javax.swing.BoxLayout
import javax.swing.ButtonGroup
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JOptionPane
import javax.swing.JPanel
import javax.swing.JTextPane
import javax.swing.JToggleButton
import javax.swing.KeyStroke
import javax.swing.SwingUtilities
import javax.swing.text.BadLocationException
import javax.swing.text.DefaultCaret
import javax.swing.text.Style
import javax.swing.text.StyleConstants
import javax.swing.text.StyledDocument
import javax.swing.text.html.HTMLDocument
import javax.swing.text.html.HTMLEditorKit

/**
 * Fallback chat UI for IDEs without JCEF (see [WebChatPanel] for the default).
 *
 * The Swing panel rendered inside the `CodePilot` tool window. Holds:
 * - A scrollable message log (HTML-rendered user / assistant / tool_call / plan / usage rows).
 * - An input area with a Send / Cancel button.
 *
 * All rendering and I/O hops through the EDT for Swing and coroutines on [Dispatchers.IO] for JSON-RPC.
 */
class ChatPanel(private val project: com.intellij.openapi.project.Project) : ChatHost {

    private val log = logger<ChatPanel>()

 // ----- Subsystem: client -----
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Swing)
    private val client: CodepilotClient?
        get() = CodepilotService.getInstance(project).client()

    private var sessionId: String? = null
 /** Map of in-progress assistant messageId → buffered text (for streaming). */
    private val streamingMessages = mutableMapOf<String, String>()
 /** Map of in-progress assistant messageId → the HTML element rendered in place. */
    private val streamingElements = mutableMapOf<String, javax.swing.text.Element>()
 /** Assistant messageIds we streamed, so the trailing `message` event is not re-rendered. */
    private val streamedMessageIds = mutableSetOf<String>()
 /** Map of toolCallId → buffered JSON (for tool_call input streaming). */
    private val streamingToolInputs = mutableMapOf<String, String>()
 /** Most recent plan steps, keyed by session. */
    private var lastPlan: List<PlanStep> = emptyList()
 /** Currently active collaboration mode ("chat" | "plan" | "agent"). */
    private var currentMode: String = CodepilotSettings.getInstance().state.defaultMode
 /** Tracks whether we've synced the mode once — used to suppress system messages on the initial sync. */
    private var modeAnnounced: Boolean = false

 // ----- UI -----
    private val messagePane = JTextPane().apply {
        contentType = "text/html"
        isEditable = false
 // Update on every change so streaming renders smoothly.
        val caret: DefaultCaret = caret as DefaultCaret
        caret.updatePolicy = DefaultCaret.ALWAYS_UPDATE
        border = BorderFactory.createEmptyBorder(8, 8, 8, 8)
        background = JBColor.background()
 // Clicking a linkified `codepilot:` path opens it in the editor — the Swing
 // fallback's version of the web UI's click-to-open (see openPath).
        addHyperlinkListener { e ->
            if (e.eventType == javax.swing.event.HyperlinkEvent.EventType.ACTIVATED) {
                e.description?.let { openPath(it) }
            }
        }
    }
    private val scroll = JBScrollPane(messagePane).apply {
        verticalScrollBarPolicy = JBScrollPane.VERTICAL_SCROLLBAR_ALWAYS
        preferredSize = Dimension(640, 360)
    }
    private val inputArea = JBTextArea(4, 60).apply {
        lineWrap = true
        wrapStyleWord = true
        border = BorderFactory.createCompoundBorder(
            BorderFactory.createLineBorder(JBColor.border(), 1),
            BorderFactory.createEmptyBorder(6, 6, 6, 6),
        )
        font = UIUtil.getLabelFont()
 // Ctrl+Enter / Cmd+Enter triggers Send.
        getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("ENTER ctrl"), "send")
        getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("ENTER meta"), "send")
        actionMap.put("send", object : AbstractAction() {
            override fun actionPerformed(e: ActionEvent?) { sendCurrentInput() }
        })
    }
    /** Timestamp of the last composer edit; permission dialogs wait for typing to settle. */
    private val lastTypingAt = java.util.concurrent.atomic.AtomicLong(0L)

    private fun noteTyping() {
        lastTypingAt.set(System.currentTimeMillis())
    }

    /** Mirror the web/TUI 800ms typing gate so an approval dialog never steals a keystroke mid-sentence. */
    private fun awaitTypingSettled() {
        while (System.currentTimeMillis() - lastTypingAt.get() < 800L) {
            try {
                Thread.sleep(50)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }
    }

    init {
        inputArea.document.addDocumentListener(object : javax.swing.event.DocumentListener {
            override fun insertUpdate(e: javax.swing.event.DocumentEvent?) { noteTyping() }
            override fun removeUpdate(e: javax.swing.event.DocumentEvent?) { noteTyping() }
            override fun changedUpdate(e: javax.swing.event.DocumentEvent?) { noteTyping() }
        })
    }

    private val sendButton = JButton(CodePilotBundle.message("chat.send")).apply {
        addActionListener { sendCurrentInput() }
        isEnabled = false
    }
    private val cancelButton = JButton(CodePilotBundle.message("chat.cancel")).apply {
        addActionListener { cancelCurrent() }
        isEnabled = false
    }
    private val newSessionButton = JButton(CodePilotBundle.message("chat.newSession")).apply {
        addActionListener { startNewSession() }
    }
    private val reconnectButton = JButton(CodePilotBundle.message("chat.reconnect")).apply {
        toolTipText = "Restart the CodePilot engine connection."
        addActionListener { reconnect() }
        isVisible = false
    }
    private val statusLabel = JLabel(CodePilotBundle.message("chat.starting")).apply {
        horizontalAlignment = JLabel.LEFT
        border = BorderFactory.createEmptyBorder(2, 8, 2, 8)
        foreground = JBColor.GRAY
    }

 // Mode toggle (Ask / Plan / Agent).
    private val modeGroup = ButtonGroup()
    private val askToggle = JToggleButton(CodePilotBundle.message("chat.ask")).apply {
        toolTipText = CodePilotBundle.message("chat.ask.hint")
        isFocusable = false
        actionCommand = "chat"
    }
    private val planToggle = JToggleButton(CodePilotBundle.message("chat.plan")).apply {
        toolTipText = CodePilotBundle.message("chat.plan.hint")
        isFocusable = false
        actionCommand = "plan"
    }
    private val agentToggle = JToggleButton(CodePilotBundle.message("chat.agent")).apply {
        toolTipText = CodePilotBundle.message("chat.agent.hint")
        isFocusable = false
        actionCommand = "agent"
    }
    private val modeBar = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.X_AXIS)
        border = BorderFactory.createEmptyBorder(2, 8, 4, 8)
        add(JLabel(CodePilotBundle.message("chat.mode")))
        add(Box.createHorizontalStrut(6))
 // Register in group so only one is selected at a time.
        listOf(askToggle, planToggle, agentToggle).forEach { btn ->
            modeGroup.add(btn)
            btn.addActionListener { onModeButtonClicked(btn.actionCommand) }
        }
        add(askToggle)
        add(Box.createHorizontalStrut(4))
        add(planToggle)
        add(Box.createHorizontalStrut(4))
        add(agentToggle)
        add(Box.createHorizontalGlue())
    }

 /** Reflect [mode] in the toggle bar without re-triggering the listener. */
    private fun syncModeToggles(mode: String) {
        val target = when (mode) {
            "chat" -> askToggle
            "plan" -> planToggle
            "agent" -> agentToggle
            else -> agentToggle
        }
        for (b in listOf(askToggle, planToggle, agentToggle)) b.isSelected = (b === target)
    }

    override val component: JComponent = buildComponent()

    private fun buildComponent(): JComponent {
        val toolbar = JPanel().apply {
            layout = BoxLayout(this, BoxLayout.X_AXIS)
            add(newSessionButton)
            add(Box.createHorizontalStrut(8))
            add(reconnectButton)
            add(Box.createHorizontalGlue())
        }

        val north = JPanel().apply {
            layout = BoxLayout(this, BoxLayout.Y_AXIS)
            add(toolbar)
            add(modeBar)
        }
 // Seed the selected toggle from the local default until the server confirms.
        syncModeToggles(currentMode)

        val bottomBar = JPanel().apply {
            layout = BoxLayout(this, BoxLayout.X_AXIS)
            add(Box.createHorizontalGlue())
            add(cancelButton)
            add(Box.createHorizontalStrut(8))
            add(sendButton)
        }

        val south = JPanel(BorderLayout()).apply {
            add(inputArea, BorderLayout.CENTER)
            add(bottomBar, BorderLayout.SOUTH)
        }

        return JPanel(BorderLayout()).apply {
            add(north, BorderLayout.NORTH)
            add(scroll, BorderLayout.CENTER)
            add(south, BorderLayout.SOUTH)
            add(statusLabel, BorderLayout.PAGE_END)
        }
    }

    init {
        startClientAndSubscribe()
    }

    override fun dispose() {
        scope.cancel()
    }

 // ----- Public hook: chat panel can pre-fill text from the editor action -----
    fun prefillInput(text: String) {
        SwingUtilities.invokeLater {
            val existing = inputArea.text
            inputArea.text = if (existing.isBlank()) text else "$existing\n\n$text"
            inputArea.caretPosition = inputArea.text.length
            inputArea.requestFocusInWindow()
        }
    }

 /** Drop a file reference into the composer, without sending.
 * The Swing fallback has no chip UI, so it falls back to `@path:lines` text. */
    override fun addReference(path: String, startLine: Int?, endLine: Int?, newChat: Boolean) {
        if (newChat) startNewSession()
        prefillInput(refText(path, startLine, endLine))
    }

    override fun askAboutCode(path: String, startLine: Int?, endLine: Int?, question: String) {
        prefillInput("${refText(path, startLine, endLine)}\n\n$question")
    }

    /** `@path` or `@path:12-24` — the composer's plain-text reference syntax. */
    private fun refText(path: String, startLine: Int?, endLine: Int?): String = when {
        startLine == null -> "@$path"
        endLine == null || endLine == startLine -> "@$path:$startLine"
        else -> "@$path:$startLine-$endLine"
    }

    /** Swing fallback has no JCEF Settings tab — open the IDE CodePilot configurable. */
    override fun openSettings(section: String?) {
        SwingUtilities.invokeLater {
            ShowSettingsUtil.getInstance().showSettingsDialog(project, CodepilotSettingsConfigurable::class.java)
        }
    }

 // ----- Subsystem wire-up -----

    private fun startClientAndSubscribe() {
        scope.launch(Dispatchers.IO) {
            val c = client
            if (c == null) {
                SwingUtilities.invokeLater { statusLabel.text = "Failed to start codepilot process. Check Settings → Tools → CodePilot." }
                return@launch
            }
 // Open a session up front; create lazily on first send if it fails.
            try {
                sessionId = CodepilotService.getInstance(project).newSessionId()
                SwingUtilities.invokeLater { statusLabel.text = "Connected. session=${sessionId?.take(8) ?: "?"}" }
            } catch (t: Throwable) {
                log.warn("Initial session creation failed: ${t.message}", t)
            }
            sendButton.isEnabled = true

 // Subscribe to the per-session event flow (also receives global notifications).
            c.events.collect { msg ->
                when (msg) {
                    is IncomingMessage.ServerRequest -> handleServerRequest(msg)
                    is IncomingMessage.Notification -> handleNotification(msg)
                    is IncomingMessage.Response -> handleServerResponse(msg)
                    is IncomingMessage.Error -> {
                        appendSystem("Server error ${msg.error.get("code")?.asInt}: ${msg.error.get("message")?.asString}")
                    }
                    is IncomingMessage.Failure -> {
                        appendSystem("Connection failure: ${msg.message}")
                        sendButton.isEnabled = false
                        cancelButton.isEnabled = false
                        reconnectButton.isVisible = true
                    }
                }
            }
        }
    }

    private fun handleServerRequest(msg: IncomingMessage.ServerRequest) {
        when (msg.method) {
            "permission/request" -> {
                val requestId = msg.params.get("requestId").asString
                val toolName = msg.params.get("toolName").asString
                val reason = msg.params.get("reason")?.asString ?: ""
                val pluginName = msg.params.get("pluginName")?.asString ?: ""
                val input = msg.params.get("input")?.toString() ?: ""
                val provenance = parsePermissionProvenance(msg.params.get("provenance"))
                val alwaysProposal = parseAlwaysProposal(msg.params.get("alwaysProposal"))
                val sandboxEscalation = msg.params.get("sandboxEscalation")?.takeIf { it.isJsonPrimitive }?.asBoolean == true
                val profile = msg.params.get("profile")
                val profileSummary = profile?.takeIf { it.isJsonObject }
                    ?.asJsonObject?.get("summary")?.takeIf { it.isJsonArray }
                    ?.asJsonArray?.mapNotNull { if (it.isJsonPrimitive) it.asString else null } ?: emptyList()
                val profileWarnings = profile?.takeIf { it.isJsonObject }
                    ?.asJsonObject?.get("warnings")?.takeIf { it.isJsonArray }
                    ?.asJsonArray?.mapNotNull { if (it.isJsonPrimitive) it.asString else null } ?: emptyList()
                scope.launch(Dispatchers.IO) {
 // Ack the reverse call first so the server-side promise
 // resolves, then deliver the decision via permission/respond.
                    client?.ackServerRequest(msg.id)
                    awaitTypingSettled()
                    val choice = withContext(Dispatchers.Swing) {
                        askUserPermission(
                            toolName,
                            reason,
                            input,
                            profileSummary,
                            profileWarnings,
                            pluginName,
                            provenance,
                            alwaysProposal,
                            sandboxEscalation,
                        )
                    }
                    client?.respondPermission(requestId, choice.decision, choice.feedback)
                }
            }
            "question/request" -> {
                val requestId = msg.params.get("requestId").asString
                scope.launch(Dispatchers.IO) {
                    client?.ackServerRequest(msg.id)
                    val answers = askUserQuestions(
                        msg.params.getAsJsonArray("questions"),
                        msg.params.get("source"),
                    )
                    client?.respondQuestion(requestId, answers)
                }
            }
            "diagnostics/request" -> {
                // Inline reply (not ack + respond): the server reads the result
                // of this very request. Always reply, even on failure, or the
                // server-side promise leaks.
                val path = msg.params.get("path")?.takeIf { !it.isJsonNull }?.asString
                val result = try {
                    collectDiagnostics(path)
                } catch (e: Throwable) {
                    JsonObject().apply { addProperty("unavailable", true) }
                }
                client?.replyServerRequest(msg.id, result)
            }
            else -> {
                appendSystem("Unhandled server request: ${msg.method}")
            }
        }
    }

 /**
 * Structured questions (ask_user_question / plan_done). Asked sequentially:
 * a question with options becomes a combo-box dialog (multi-select via a
 * checkbox list), one without options becomes a free-text input. Cancel/X
 * yields an empty answer — fail-closed (plan_done reads a missing "Approve"
 * as "not approved"). Returns the answers map keyed by question id.
 */
    private fun askUserQuestions(
        questions: com.google.gson.JsonArray?,
        source: com.google.gson.JsonElement? = null,
    ): JsonObject {
        val answers = JsonObject()
        if (questions == null) return answers
        val mcpServer = source?.takeIf { it.isJsonObject }?.asJsonObject
            ?.takeIf { it.get("kind")?.asString == "mcp" }
            ?.get("server")?.asString
        val sourceTitle = if (!mcpServer.isNullOrEmpty()) "MCP: $mcpServer" else "CodePilot"
        for (el in questions) {
            val q = el.asJsonObject
            val id = q.get("id")?.asString ?: continue
            val header = q.get("header")?.asString
            val question = q.get("question")?.asString ?: ""
            val options = q.getAsJsonArray("options")
            val multiSelect = q.get("multiSelect")?.asBoolean ?: false
            val title = if (header != null) "$sourceTitle: $header" else sourceTitle
            appendSystem("❓ $question")
            if (options != null && options.size() > 0) {
                val labels = options.map { it.asJsonObject.get("label").asString }.toTypedArray()
                if (multiSelect) {
 // Multi-select: checkbox list inside a confirm dialog.
                    val boxes = labels.map { javax.swing.JCheckBox(it) }
                    val panel = javax.swing.JPanel(java.awt.GridLayout(0, 1))
                    panel.add(javax.swing.JLabel(question))
                    boxes.forEach { panel.add(it) }
                    val ok = JOptionPane.showConfirmDialog(
                        component, panel, title, JOptionPane.OK_CANCEL_OPTION, JOptionPane.QUESTION_MESSAGE,
                    )
                    if (ok == JOptionPane.OK_OPTION) {
                        val arr = com.google.gson.JsonArray()
                        boxes.forEachIndexed { i, b -> if (b.isSelected) arr.add(labels[i]) }
                        answers.add(id, arr)
                    }
                } else {
                    val pick = JOptionPane.showInputDialog(
                        component, question, title, JOptionPane.QUESTION_MESSAGE,
                        null, labels, labels[0],
                    )
                    if (pick != null) answers.addProperty(id, pick.toString())
                }
            } else {
 // Free-text fallback when the question has no options.
                val text = JOptionPane.showInputDialog(component, question, title, JOptionPane.QUESTION_MESSAGE)
                if (text != null) answers.addProperty(id, text)
            }
        }
        return answers
    }

    private fun handleNotification(msg: IncomingMessage.Notification) {
        when (msg.method) {
            "event" -> onSessionEvent(msg.params)
            "session/usage" -> {
                val usage = msg.params.get("usage")?.toString() ?: "{}"
                SwingUtilities.invokeLater { statusLabel.text = "Usage: $usage" }
            }
            else -> {
                appendSystem("Unhandled server notification: ${msg.method}")
            }
        }
    }

    private fun handleServerResponse(msg: IncomingMessage.Response) {
 // Streamed responses are wrapped in the `event` notification — 
 // But some servers may also send bare results. Treat generically.
        appendSystem("Response id=${msg.result}")
    }

 /** Permission dialog: Deny (default focus), Deny with feedback, Allow once, and
     * the always-grant buttons the server proposal actually supports. */
    private fun askUserPermission(
        toolName: String,
        reason: String,
        input: String,
        profileSummary: List<String>,
        profileWarnings: List<String>,
        pluginName: String = "",
        provenance: PermissionProvenance? = null,
        alwaysProposal: PermissionAlwaysProposal? = null,
        sandboxEscalation: Boolean = false,
    ): PermissionChoice {
        val detail = buildPermissionDetail(
            toolName,
            reason,
            if (input.isNotEmpty()) prettyJson(input).take(1024) else input,
            profileSummary,
            profileWarnings,
            pluginName,
            provenance,
            alwaysProposal,
            sandboxEscalation,
        )
        val alwaysAvailable = alwaysProposal?.rules?.isNotEmpty() == true
        val options = mutableListOf(
            CodePilotBundle.message("chat.permission.deny"),
            CodePilotBundle.message("chat.permission.denyWithFeedback"),
            CodePilotBundle.message("chat.permission.allowOnce"),
        )
        if (alwaysAvailable) {
            options.add(CodePilotBundle.message("chat.permission.alwaysSession"))
            options.add(CodePilotBundle.message("chat.permission.alwaysProject"))
            options.add(CodePilotBundle.message("chat.permission.alwaysGlobal"))
        }
        val choice = try {
            JOptionPane.showOptionDialog(
                component,
                detail,
                CodePilotBundle.message("chat.permission.title", toolName),
                JOptionPane.DEFAULT_OPTION,
                JOptionPane.WARNING_MESSAGE,
                null,
                options.toTypedArray(),
                options[0],
            )
        } finally {
            SwingUtilities.invokeLater { inputArea.requestFocusInWindow() }
        }
        return when (choice) {
            0 -> PermissionChoice("deny")
            1 -> {
                val feedback = JOptionPane.showInputDialog(
                    component,
                    CodePilotBundle.message("chat.permission.feedback.prompt"),
                    CodePilotBundle.message("chat.permission.feedback.title", toolName),
                    JOptionPane.QUESTION_MESSAGE,
                ) as? String
                val trimmed = feedback?.trim().orEmpty()
                PermissionChoice("deny", trimmed.takeIf { it.isNotEmpty() })
            }
            2 -> PermissionChoice("allow")
            3 -> if (alwaysAvailable) PermissionChoice("always") else PermissionChoice("deny")
            4 -> if (alwaysAvailable) PermissionChoice("always-project") else PermissionChoice("deny")
            5 -> if (alwaysAvailable) PermissionChoice("always-user") else PermissionChoice("deny")
            else -> PermissionChoice("deny")
        }
    }

    private fun prettyJson(raw: String): String = try {
        com.google.gson.JsonParser.parseString(raw).toString()
    } catch (_: Throwable) {
        raw
    }

 // ----- Send / cancel -----

    private fun sendCurrentInput() {
        val text = inputArea.text.trim()
        if (text.isEmpty()) return
        val c = client
        if (c == null) {
            appendSystem("Not connected.")
            return
        }
        val sid = sessionId
        if (sid == null) {
 // Try to lazily open a session and requeue.
            scope.launch(Dispatchers.IO) {
                val newId = CodepilotService.getInstance(project).newSessionId()
                sessionId = newId
                if (newId != null) {
                    appendUser(text)
                    inputArea.text = ""
                    sendButton.isEnabled = false
                    cancelButton.isEnabled = true
                    c.sendPrompt(newId, text)
                    statusLabel.text = "Streaming…"
                } else {
                    appendSystem("Failed to open session.")
                }
            }
            return
        }
        appendUser(text)
        inputArea.text = ""
        sendButton.isEnabled = false
        cancelButton.isEnabled = true
        c.sendPrompt(sid, text)
        statusLabel.text = "Streaming…"
    }

    private fun cancelCurrent() {
        val sid = sessionId ?: return
        client?.cancelPrompt(sid)
        cancelButton.isEnabled = false
        sendButton.isEnabled = true
        statusLabel.text = "Cancelled."
    }

    /** Re-establish the engine connection after a failure and re-subscribe. The
     * cached client is dropped first so the service re-spawns a live process
     * instead of handing back the dead one. */
    private fun reconnect() {
        reconnectButton.isVisible = false
        statusLabel.text = "Reconnecting…"
        appendSystem("Reconnecting…")
        scope.launch(Dispatchers.IO) {
            runCatching { CodepilotService.getInstance().resetClient() }
            SwingUtilities.invokeLater { startClientAndSubscribe() }
        }
    }

    private fun startNewSession() {
        scope.launch(Dispatchers.IO) {
            try {
                val newId = CodepilotService.getInstance(project).newSessionId()
                sessionId = newId
                streamingMessages.clear()
                streamingElements.clear()
                streamedMessageIds.clear()
                streamingToolInputs.clear()
 // Reset the mode latch: the new session will report its own mode.
                val settings = CodepilotSettings.getInstance().state
                currentMode = CodepilotSettings.normalizeMode(settings.defaultMode)
                modeAnnounced = false
                SwingUtilities.invokeLater {
                    messagePane.text = ""
                    syncModeToggles(currentMode)
                    statusLabel.text = "New session: ${newId?.take(8) ?: "(failed)"}"
                }
            } catch (t: Throwable) {
                appendSystem("Failed to open new session: ${t.message}")
            }
        }
    }

 /**
 * User clicked Ask/Plan/Agent. Optimistically update the toggle and ask the server to
 * switch the session's collaboration mode. The server will confirm with a `mode` event;
 * if it disagrees (stale state / unknown session), the next event resyncs the UI.
 */
    private fun onModeButtonClicked(mode: String) {
        val previous = currentMode
        if (mode == previous) return
        currentMode = mode
        syncModeToggles(mode)
        val sid = sessionId
        if (sid == null) {
 // No session yet — just persist locally so the next session/new uses it.
            appendSystem("Mode set to ${prettyMode(mode)} (will apply to next session).")
            return
        }
        scope.launch(Dispatchers.IO) {
            val ok = client?.setMode(sid, mode) ?: false
            if (!ok) {
                SwingUtilities.invokeLater {
                    currentMode = previous
                    syncModeToggles(previous)
                    appendSystem("Server refused mode switch to ${prettyMode(mode)}.")
                }
            }
        }
    }

    private fun prettyMode(mode: String): String = when (mode) {
        "chat" -> "Ask"
        "plan" -> "Plan"
        "agent" -> "Agent"
        else -> mode
    }

 // ----- Message rendering -----

    private fun appendUser(text: String) {
        appendHtml("<div style='margin:6px 0'><b style='color:#3a6df0'>You:</b><br><pre style='background:${codeBg()};padding:6px;border-radius:4px;white-space:pre-wrap'>${escape(text)}</pre></div>")
    }

    private fun appendSystem(text: String) {
        appendHtml("<div style='margin:4px 0;color:#888;font-style:italic'>[${escape(text)}]</div>")
    }

    /** Markup for one assistant message; shared by append and in-place streaming. */
    private fun assistantHtml(text: String): String =
        "<div style='margin:6px 0'><b style='color:#2f7d3a'>CodePilot:</b><br>${escape(text).replace("\n", "<br>")}</div>"

    private fun appendAssistant(text: String) {
        appendHtml(assistantHtml(text))
    }

    private fun appendToolCall(name: String, input: String) {
        appendHtml(
            "<div style='margin:6px 0'>" +
                "<details><summary><b style='color:#a35b00'>tool_call: ${escape(name)}</b></summary>" +
                "<pre style='background:${codeBg()};padding:6px;border-radius:4px;white-space:pre-wrap'>${escape(prettyJson(input))}</pre>" +
                "</details></div>"
        )
    }

    private fun appendToolResult(name: String, content: String, isError: Boolean) {
        val color = if (isError) "#a00000" else "#555"
        val body = linkify(escape(content.take(4000))) + if (content.length > 4000) "\n…" else ""
        appendHtml("<div style='margin:6px 0'><b style='color:$color'>tool_result: ${escape(name)}</b><br><pre style='background:${codeBg()};padding:6px;border-radius:4px;white-space:pre-wrap'>$body</pre></div>")
    }

    private fun appendPlan(steps: List<PlanStep>) {
        lastPlan = steps
        val sb = StringBuilder("<div style='margin:6px 0'><b style='color:#555'>Plan:</b><ol>")
        for (s in steps) {
            sb.append("<li>[${escape(s.status)}] ${escape(s.title)}")
        }
        sb.append("</ol></div>")
        appendHtml(sb.toString())
    }

    private fun appendUsage(usage: UsageInfo) {
        val txt = "tokens in=${usage.input} out=${usage.output}" +
            (usage.cacheRead?.let { " cacheRead=$it" } ?: "") +
            (usage.cacheWrite?.let { " cacheWrite=$it" } ?: "") +
            (usage.costUSD?.let { " cost=$$it" } ?: "")
        appendSystem(txt)
    }

    private fun appendError(message: String, recoveryHint: String? = null) {
        appendHtml(buildErrorHtml(message, recoveryHint))
    }

 /**
  * Append a streamed delta to the in-progress assistant buffer and render it
  * in place. The first delta inserts one block carrying a stable element id;
  * subsequent deltas rewrite that same block via setOuterHTML rather than
  * appending a fresh (duplicating) copy. The trailing `message` event for the
  * same id is then suppressed (see onSessionEvent / streamedMessageIds).
  */
    private fun streamAssistantDelta(messageId: String, delta: String) {
        val combined = (streamingMessages[messageId] ?: "") + delta
        streamingMessages[messageId] = combined
        streamedMessageIds.add(messageId)
        SwingUtilities.invokeLater {
            val doc: HTMLDocument = messagePane.styledDocument as HTMLDocument
            val domId = "cp-msg-$messageId"
            val html = "<div id='$domId' style='margin:6px 0'>" +
                "<b style='color:#2f7d3a'>CodePilot:</b><br>${escape(combined).replace("\n", "<br>")}</div>"
            try {
                val existing = doc.getElement(domId)
                if (existing != null) {
                    doc.setOuterHTML(existing, html)
                } else {
                    val kit = messagePane.editorKit as HTMLEditorKit
                    kit.insertHTML(doc, doc.length, html, 0, 0, null)
                }
                messagePane.caretPosition = doc.length
            } catch (e: Exception) {
                log.warn("streamAssistantDelta failed: ${e.message}", e)
            }
        }
    }

 /** Stream a tool_call input by buffering partial JSON until the tool_call message arrives. */
    private fun streamToolInputDelta(toolCallId: String, partialJson: String) {
        streamingToolInputs[toolCallId] = (streamingToolInputs[toolCallId] ?: "") + partialJson
    }

 // ----- HTML helpers -----

    private fun codeBg(): String = if (JBColor.isBright()) "#f0f0f0" else "#2b2b2b"
    private fun appendHtml(html: String) {
        SwingUtilities.invokeLater {
            val doc: HTMLDocument = messagePane.styledDocument as HTMLDocument
            try {
 // Use insertAfterEnd on the body element so we keep existing styling.
                val kit = messagePane.editorKit as HTMLEditorKit
                kit.insertHTML(doc, doc.length, html, 0, 0, null)
                messagePane.caretPosition = doc.length
            } catch (e: BadLocationException) {
                log.warn("appendHtml failed: ${e.message}", e)
            }
        }
    }


 /** Open a `path` or `path:line(:col)` reference in the editor. Mirrors
  * WebChatPanel.openFile; disk is never written. */
    private fun openPath(raw: String) {
        val (path, line) = parsePathLine(raw)
        val cwd = project.basePath ?: System.getProperty("user.dir") ?: "."
        val abs = if (File(path).isAbsolute) path else File(cwd, path).path
        ApplicationManager.getApplication().invokeLater {
            val vf = LocalFileSystem.getInstance().refreshAndFindFileByPath(abs) ?: return@invokeLater
            OpenFileDescriptor(project, vf, ((line ?: 1) - 1).coerceAtLeast(0), 0).navigate(true)
        }
    }

  /**
   * Answer a `diagnostics/request` from the IDE's code analyzer. A `path`
   * (workspace-relative or absolute) returns that file's diagnostics; omitting
   * it returns diagnostics for every open document. Severities map to the wire
   * enum (error/warning/info/hint). Runs inside a read action.
   */
    private fun collectDiagnostics(path: String?): JsonObject {
        val cwd = project.basePath ?: System.getProperty("user.dir") ?: "."
        return ReadAction.compute<JsonObject, RuntimeException> {
            val result = JsonObject()
            if (path != null) {
                val abs = if (File(path).isAbsolute) path else File(cwd, path).path
                val vf = LocalFileSystem.getInstance().refreshAndFindFileByPath(abs)
                val arr = JsonArray()
                if (vf != null) {
                    val doc = FileDocumentManager.getInstance().getDocument(vf)
                    if (doc != null) for (d in diagnosticsForDocument(doc)) arr.add(d)
                }
                result.add("diagnostics", arr)
            } else {
                val files = JsonArray()
                for (vf in openDocumentFiles()) {
                    val doc = FileDocumentManager.getInstance().getDocument(vf) ?: continue
                    val diags = diagnosticsForDocument(doc)
                    if (diags.isEmpty) continue
                    val entry = JsonObject()
                    val rel = vf.path.removePrefix("$cwd/")
                    entry.addProperty("path", rel)
                    entry.add("diagnostics", diags)
                    files.add(entry)
                }
                result.add("files", files)
            }
            result
        }
    }

 /** Files currently open in an editor (best-effort workspace set). */
    private fun openDocumentFiles(): Set<VirtualFile> {
        return com.intellij.openapi.fileEditor.FileEditorManager
            .getInstance(project)
            .openFiles
            .toSet()
    }

 /** Highlights for one document as wire diagnostic objects. */
    private fun diagnosticsForDocument(doc: Document): JsonArray {
        val arr = JsonArray()
        DaemonCodeAnalyzerImpl.processHighlights(
            doc,
            project,
            HighlightSeverity.INFORMATION,
            0,
            doc.textLength,
        ) { info ->
            val sev = when {
                info.severity >= HighlightSeverity.ERROR -> "error"
                info.severity >= HighlightSeverity.WARNING -> "warning"
                info.severity >= HighlightSeverity.INFORMATION -> "info"
                else -> "hint"
            }
            val description = info.description
            if (description != null) {
                val startLine = doc.getLineNumber(info.startOffset)
                val startCol = info.startOffset - doc.getLineStartOffset(startLine)
                val endLine = doc.getLineNumber(info.endOffset)
                val endCol = info.endOffset - doc.getLineStartOffset(endLine)
                val d = JsonObject()
                d.addProperty("line", startLine + 1)
                d.addProperty("column", startCol + 1)
                d.addProperty("endLine", endLine + 1)
                d.addProperty("endColumn", endCol + 1)
                d.addProperty("severity", sev)
                d.addProperty("message", description)
                arr.add(d)
            }
            true
        }
        return arr
    }

 // ----- Event normalization from server `event` notifications -----
 /**
 * The server sends notifications of the form `event { sessionId, event: Event }`.
 * We unwrap here and dispatch on the event `type`.
 */
    fun onSessionEvent(wrapper: JsonObject) {
        val event = wrapper.get("event")?.asJsonObject ?: return
        when (event.get("type")?.asString) {
            "message" -> {
                val role = event.get("role")?.asString ?: "assistant"
                val messageId = event.get("id")?.asString
                val content = event.getAsJsonArray("content") ?: return
                val text = StringBuilder()
                for (el in content) {
                    val block = el.asJsonObject
                    if (block.get("type")?.asString == "text") {
                        text.append(block.get("text")?.asString ?: "")
                    } else if (block.get("type")?.asString == "tool_use") {
                        val name = block.get("name")?.asString ?: "?"
                        val input = block.get("input")?.toString() ?: "{}"
                        appendToolCall(name, input)
                    }
                }
 // If this assistant message was already rendered incrementally via
 // message_delta, the final event is a duplicate — drop it. Clear the
 // per-message streaming state either way.
                if (messageId != null && streamedMessageIds.remove(messageId)) {
                    streamingMessages.remove(messageId)
                    return
                }
                if (text.isNotEmpty()) {
                    if (role == "user") appendUser(text.toString()) else appendAssistant(text.toString())
                }
            }
            "message_delta" -> {
                val messageId = event.get("messageId")?.asString ?: return
                val delta = event.getAsJsonObject("delta") ?: return
                when (delta.get("type")?.asString) {
                    "text" -> streamAssistantDelta(messageId, delta.get("text")?.asString ?: "")
                    "tool_input_json" -> {
                        val toolCallId = delta.get("toolCallId")?.asString ?: return
                        streamToolInputDelta(toolCallId, delta.get("partialJson")?.asString ?: "")
                    }
                }
            }
            "tool_call" -> {
                val name = block(event, "name") ?: "?"
                val id = block(event, "id") ?: ""
                val input = block(event, "input") ?: "{}"
                appendToolCall(name, input)
                if (id.isNotEmpty()) streamingToolInputs.remove(id)
            }
            "tool_result" -> {
                val name = block(event, "name") ?: "?"
                val content = block(event, "content") ?: ""
                val isError = block(event, "isError")?.toBoolean() ?: false
                appendToolResult(name, content, isError)
            }
            "plan" -> {
                val arr = event.getAsJsonArray("steps") ?: return
                val steps = arr.map { el ->
                    val o = el.asJsonObject
                    PlanStep(
                        id = o.get("id")?.asString ?: "",
                        title = o.get("title")?.asString ?: "",
                        status = o.get("status")?.asString ?: "pending",
                    )
                }
                appendPlan(steps)
            }
            "usage" -> {
                val usage = event.getAsJsonObject("usage") ?: return
                appendUsage(
                    UsageInfo(
                        input = usage.get("input")?.asLong ?: 0,
                        output = usage.get("output")?.asLong ?: 0,
                        cacheRead = usage.get("cacheRead")?.asLong,
                        cacheWrite = usage.get("cacheWrite")?.asLong,
                        costUSD = usage.get("costUSD")?.asDouble,
                    )
                )
            }
            "compaction" -> appendSystem("Context compacted: ${event.get("summary")?.asString ?: ""}")
            "status" -> {
                val status = event.get("status")?.asString ?: ""
                SwingUtilities.invokeLater { statusLabel.text = "Status: $status" }
            }
            "mode" -> {
                val newMode = event.get("mode")?.asString ?: return
                val previous = currentMode
                currentMode = newMode
                SwingUtilities.invokeLater { syncModeToggles(newMode) }
                if (modeAnnounced) {
 // Suppress the very first sync (it just echoes our initial toggle state).
                    if (newMode != previous) {
                        appendSystem("Mode → ${prettyMode(newMode)}.")
                    }
                } else {
                    modeAnnounced = true
                }
            }
            "error" -> appendError(
                event.get("message")?.asString ?: "unknown error",
                event.get("recoveryHint")?.takeIf { it.isJsonPrimitive }?.asString,
            )
        }
    }

    private fun block(o: JsonObject, key: String): String? =
        o.get(key)?.let {
            if (it.isJsonNull) null else if (it.isJsonPrimitive) it.asString else it.toString()
        }

    companion object {
        // A workspace path (with `/` or a short file extension), optionally
        // `:line(:col)`. Matches on already-escaped text so it never swallows
        // markup. Kept conservative to avoid linkifying prose.
        private val PATH_RE = Regex(
            """(?<![\w/])((?:[\w.\-]+/)+[\w.\-]+(?::\d{1,9}(?::\d{1,9})?)?|[\w.\-]+\.[a-z0-9]{1,16}(?::\d{1,9}(?::\d{1,9})?)?)""",
            RegexOption.IGNORE_CASE,
        )

        private val ANCHOR_RE = Regex("""^(.*?[^/\\]):(\d{1,9})(?::\d{1,9})?$""")
        private val SHAPE_RE = Regex("""[\\/]|\.[a-z0-9]{1,16}$""", RegexOption.IGNORE_CASE)

        /**
         * Linkify workspace paths (optionally `:line`) in already-escaped text,
         * turning them into `<a href="path">` so a click reaches [openPath].
         * Deliberately conservative: a token is a path only when it has a `/`
         * separator or a short file extension, so prose words are left alone.
         */
        fun linkify(escaped: String): String =
            PATH_RE.replace(escaped) { m ->
                val token = m.value
                "<a href='${token}' style='color:#3a6df0;text-decoration:none'>$token</a>"
            }

        /**
         * Split a `path:line(:col)` reference into its path and 1-based line.
         * A trailing `:digits` is a line only when the head still looks like a
         * path (has a separator or a file extension); otherwise the whole string
         * is the path and the line is null. Windows `C:\…` stays intact.
         */
        fun parsePathLine(raw: String): Pair<String, Int?> {
            val anchor = ANCHOR_RE.find(raw)
            val head = anchor?.groupValues?.get(1)
            val hasShape = head != null && SHAPE_RE.containsMatchIn(head)
            val path = if (hasShape) head!! else raw
            val line = if (hasShape) anchor!!.groupValues[2].toIntOrNull()?.takeIf { it > 0 } else null
            return path to line
        }

        /**
         * Assemble the permission dialog body: tool, reason, and input followed
         * by the server-computed profile summary and warning lines verbatim.
         * Those lines are rendered as they arrive — the server already phrased
         * them for display, so every client shows the same wording.
         */
        private fun escape(s: String): String = s
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&#39;")

        /**
         * Error row markup: the failure message followed by the
         * server-computed recovery hint verbatim when the event carries one.
         * The hint arrives display-ready from the engine — clients outside
         * the TypeScript rendering kit show the same guidance without
         * reimplementing the classification.
         */
        fun buildErrorHtml(message: String, recoveryHint: String?): String {
            val base = "<div style='margin:6px 0;color:#a00000'><b>Error:</b> ${escape(message)}"
            return if (recoveryHint.isNullOrEmpty()) {
                "$base</div>"
            } else {
                "$base<br><span style='color:#666666'>${escape(recoveryHint)}</span></div>"
            }
        }

        fun buildPermissionDetail(
            toolName: String,
            reason: String,
            input: String,
            profileSummary: List<String>,
            profileWarnings: List<String>,
            pluginName: String = "",
            provenance: PermissionProvenance? = null,
            alwaysProposal: PermissionAlwaysProposal? = null,
            sandboxEscalation: Boolean = false,
        ): String = buildString {
            append(CodePilotBundle.message("chat.permission.tool")).append(" ").append(toolName).append("\n")
            if (sandboxEscalation) {
                append(CodePilotBundle.message("chat.permission.sandboxEscalation")).append("\n")
            }
            if (pluginName.isNotEmpty()) {
                append(CodePilotBundle.message("chat.permission.plugin", pluginName)).append("\n")
            }
            if (reason.isNotEmpty()) {
                append(CodePilotBundle.message("chat.permission.reason")).append(" ").append(reason).append("\n")
            }
            provenance?.let { p ->
                permissionProvenanceLine(p)?.let { append(it).append("\n") }
            }
            alwaysProposal?.let { proposal ->
                if (proposal.triggers.isNotEmpty()) {
                    append(CodePilotBundle.message("chat.permission.triggeredBy"))
                        .append(" ")
                        .append(proposal.triggers.joinToString("  ·  "))
                        .append("\n")
                }
                if (proposal.rules.isNotEmpty()) {
                    val exact = if (proposal.exact) " " + CodePilotBundle.message("chat.permission.exactOnly") else ""
                    append(CodePilotBundle.message("chat.permission.alwaysGrants"))
                        .append(" ")
                        .append(proposal.rules.joinToString("  ·  ") { ruleDisplay(it) })
                        .append(exact)
                        .append("\n")
                    append(CodePilotBundle.message("chat.permission.alwaysConsequence"))
                        .append(if (!proposal.why.isNullOrBlank()) " (${proposal.why})" else "")
                        .append("\n")
                }
            }
            for (line in profileSummary + profileWarnings) {
                append(line).append("\n")
            }
            if (input.isNotEmpty()) {
                append(CodePilotBundle.message("chat.permission.input")).append("\n").append(input)
            }
        }

        /** Display form of a stored rule: `bash(npm test *)` → `npm test *`. */
        fun ruleDisplay(rule: String): String =
            if (rule.startsWith("bash(") && rule.endsWith(")")) rule.substring(5, rule.length - 1) else rule

        fun parsePermissionProvenance(el: JsonElement?): PermissionProvenance? {
            val obj = el?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
            val kind = obj.get("kind")?.takeIf { it.isJsonPrimitive }?.asString ?: return null
            return PermissionProvenance(
                kind = kind,
                detail = obj.get("detail")?.takeIf { it.isJsonPrimitive }?.asString,
                ruleScope = obj.get("ruleScope")?.takeIf { it.isJsonPrimitive }?.asString,
            )
        }

        fun parseAlwaysProposal(el: JsonElement?): PermissionAlwaysProposal? {
            val obj = el?.takeIf { it.isJsonObject }?.asJsonObject ?: return null
            val rules = obj.get("rules")?.takeIf { it.isJsonArray }?.asJsonArray
                ?.mapNotNull { if (it.isJsonPrimitive) it.asString else null } ?: return null
            val triggers = obj.get("triggers")?.takeIf { it.isJsonArray }?.asJsonArray
                ?.mapNotNull { if (it.isJsonPrimitive) it.asString else null } ?: emptyList()
            return PermissionAlwaysProposal(
                rules = rules,
                exact = obj.get("exact")?.takeIf { it.isJsonPrimitive }?.asBoolean == true,
                triggers = triggers,
                why = obj.get("why")?.takeIf { it.isJsonPrimitive }?.asString,
            )
        }

        fun permissionProvenanceLine(p: PermissionProvenance): String? {
            val kind = p.kind
            if (kind == "ask-rule" || kind == "deny-rule" || kind == "allow-rule") {
                val verbKey = when (kind) {
                    "deny-rule" -> "chat.permission.trigger.verb.deny"
                    "allow-rule" -> "chat.permission.trigger.verb.allow"
                    else -> "chat.permission.trigger.verb.ask"
                }
                val verb = CodePilotBundle.message(verbKey)
                val rule = p.detail ?: ""
                val scopeKey = p.ruleScope
                if (scopeKey != null) {
                    val scope = CodePilotBundle.message("chat.permission.trigger.scope.$scopeKey")
                    val consequence = CodePilotBundle.message("chat.permission.trigger.consequence.$scopeKey")
                    if (scopeKey == "policy") {
                        val action = if (kind == "ask-rule") CodePilotBundle.message("chat.permission.trigger.required") else verb
                        return CodePilotBundle.message("chat.permission.trigger.rule.policy", action, scope, rule)
                    }
                    return CodePilotBundle.message("chat.permission.trigger.rule.scoped", verb, scope, rule, consequence)
                }
                return CodePilotBundle.message("chat.permission.trigger.rule.plain", verb, rule)
            }
            if (kind == "sensitive-floor") {
                val floorKeys = setOf(
                    "sensitive-path",
                    "git-metadata",
                    "git-config",
                    "sensitive-read",
                    "system-root",
                    "unresolved-command",
                    "dangerous-command",
                )
                val detail = if (p.detail != null && p.detail in floorKeys) p.detail else "default"
                return CodePilotBundle.message("chat.permission.trigger.floor.$detail")
            }
            if (kind == "workspace-boundary") return CodePilotBundle.message("chat.permission.trigger.workspace")
            if (kind == "escalation") return CodePilotBundle.message("chat.permission.trigger.escalation")
            return null
        }
    }
}

data class PlanStep(val id: String, val title: String, val status: String)
data class UsageInfo(
    val input: Long,
    val output: Long,
    val cacheRead: Long? = null,
    val cacheWrite: Long? = null,
    val costUSD: Double? = null,
)

data class PermissionProvenance(
    val kind: String,
    val detail: String? = null,
    val ruleScope: String? = null,
)

data class PermissionAlwaysProposal(
    val rules: List<String>,
    val exact: Boolean = false,
    val triggers: List<String> = emptyList(),
    val why: String? = null,
)

data class PermissionChoice(
    val decision: String,
    val feedback: String? = null,
)
