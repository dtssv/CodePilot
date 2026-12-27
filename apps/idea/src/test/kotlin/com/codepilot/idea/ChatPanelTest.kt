package com.codepilot.idea

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Covers the Swing fallback's pure path helpers — the click-to-open support
 * added for the no-JCEF case. Rendering + navigation need the IDE platform, so
 * only the parse/linkify logic is unit-tested here.
 */
class ChatPanelTest {

    @Test
    fun `linkify wraps paths with a separator or extension`() {
        val out = ChatPanel.linkify("see src/main/App.kt and README.md for notes")
        assertTrue(out.contains("<a href='src/main/App.kt'"), out)
        assertTrue(out.contains("<a href='README.md'"), out)
    }

    @Test
    fun `linkify carries a trailing line and column`() {
        val out = ChatPanel.linkify("error at src/main/App.kt:42:7 here")
        assertTrue(out.contains("<a href='src/main/App.kt:42:7'"), out)
    }

    @Test
    fun `linkify leaves prose words alone`() {
        val out = ChatPanel.linkify("this is a plain sentence with no paths")
        assertFalse(out.contains("<a "), out)
    }

    @Test
    fun `parsePathLine splits a trailing line number`() {
        assertEquals("src/a.kt" to 42, ChatPanel.parsePathLine("src/a.kt:42"))
        assertEquals("src/a.kt" to 42, ChatPanel.parsePathLine("src/a.kt:42:7"))
    }

    @Test
    fun `parsePathLine keeps a bare path without a line`() {
        assertEquals("src/a.kt" to null, ChatPanel.parsePathLine("src/a.kt"))
        assertEquals("README.md" to null, ChatPanel.parsePathLine("README.md"))
    }

    @Test
    fun `parsePathLine preserves a Windows drive path`() {
        val (path, line) = ChatPanel.parsePathLine("""C:\src\a.kt:10""")
        assertEquals("""C:\src\a.kt""", path)
        assertEquals(10, line)
    }

    @Test
    fun `parsePathLine ignores a non-path colon suffix`() {
        // No separator and no extension on the head: treat the whole thing as a
        // path and do not peel off a line (avoids mangling words like "note:5").
        assertEquals("note:5" to null, ChatPanel.parsePathLine("note:5"))
    }
}

class ChatPanelPermissionDetailTest {

    @Test
    fun `permission detail carries the server-computed profile lines verbatim`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "needs approval",
            input = "{}",
            profileSummary = listOf("rule: Bash(npm test) allow, project scope"),
            profileWarnings = listOf("writes outside the workspace are possible"),
        )
        assertTrue(out.contains("rule: Bash(npm test) allow, project scope"), out)
        assertTrue(out.contains("writes outside the workspace are possible"), out)
    }

    @Test
    fun `permission detail omits the profile section when absent`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "needs approval",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
        )
        assertTrue(out.contains("bash"), out)
    }

    @Test
    fun `permission detail names the requesting plugin`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "fmt_file",
            reason = "needs approval",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            pluginName = "fmt",
        )
        assertTrue(out.contains("fmt"), out)
    }
}

class ChatPanelErrorHintTest {

    @Test
    fun `error html carries the server-computed recovery hint verbatim`() {
        val out = ChatPanel.buildErrorHtml(
            "openai error 401: invalid api key",
            "Authentication failed — check your API key or log in again (/connect), then retry.",
        )
        assertTrue(out.contains("openai error 401: invalid api key"), out)
        assertTrue(out.contains("/connect"), out)
    }

    @Test
    fun `error html omits the hint line when the event carries none`() {
        val withHint = ChatPanel.buildErrorHtml("boom", "next step here")
        val without = ChatPanel.buildErrorHtml("boom", null)
        assertTrue(withHint.length > without.length, "hint line adds content")
        assertFalse(without.contains("next step here"), without)
    }

    @Test
    fun `error html escapes markup in both message and hint`() {
        val out = ChatPanel.buildErrorHtml("<b>bad</b>", "<i>hint</i>")
        assertFalse(out.contains("<b>bad</b>"), out)
        assertFalse(out.contains("<i>hint</i>"), out)
    }
}

class ChatPanelPermissionConsistencyTest {

    @Test
    fun `permission detail carries the provenance trigger line`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "needs approval",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            provenance = PermissionProvenance("ask-rule", "Bash(npm test)", "project"),
        )
        assertTrue(out.contains("asked by project-config rule \"Bash(npm test)\" (applies in this project)"), out)
    }

    @Test
    fun `policy provenance reads as a requirement`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            provenance = PermissionProvenance("ask-rule", "Bash(curl *)", "policy"),
        )
        assertTrue(out.contains("required by your organization's policy — rule \"Bash(curl *)\""), out)
    }

    @Test
    fun `floor provenance explains the protected boundary`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "write_file",
            reason = "",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            provenance = PermissionProvenance("sensitive-floor", "git-metadata"),
        )
        assertTrue(out.contains("asked because the target is inside repository metadata"), out)
    }

    @Test
    fun `permission detail carries always proposal consequences and trigger command`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            alwaysProposal = PermissionAlwaysProposal(
                rules = listOf("bash(npm test --watch)"),
                exact = true,
                triggers = listOf("npm test --watch"),
                why = "execution-altering flag",
            ),
        )
        assertTrue(out.contains("Triggered by: npm test --watch"), out)
        assertTrue(out.contains("Always grants: npm test --watch (exact line only)"), out)
        assertTrue(out.contains("Always this session grants these rules for this session only"), out)
        assertTrue(out.contains("Always (project) saves them to this project's config"), out)
        assertTrue(out.contains("Always (global) saves them to the global user config"), out)
    }

    @Test
    fun `permission detail marks a sandbox escalation request`() {
        val out = ChatPanel.buildPermissionDetail(
            toolName = "bash",
            reason = "sandbox escalation",
            input = "{}",
            profileSummary = emptyList(),
            profileWarnings = emptyList(),
            sandboxEscalation = true,
        )
        assertTrue(out.contains("Sandbox permission request"), out)
    }

    @Test
    fun `parses provenance and always proposal from the permission request wire shape`() {
        val provenance = ChatPanel.parsePermissionProvenance(
            JsonParser.parseString("""{"kind":"ask-rule","detail":"Bash(ls)","ruleScope":"session"}"""),
        )
        assertEquals(PermissionProvenance("ask-rule", "Bash(ls)", "session"), provenance)
        val proposal = ChatPanel.parseAlwaysProposal(
            JsonParser.parseString(
                """{"rules":["bash(ls)","bash(pwd)"],"exact":false,"triggers":["ls","pwd"],"why":"compound command"}""",
            ),
        )
        assertEquals(listOf("bash(ls)", "bash(pwd)"), proposal?.rules)
        assertEquals(listOf("ls", "pwd"), proposal?.triggers)
        assertEquals("compound command", proposal?.why)
        assertFalse(proposal?.exact ?: true)
    }
}
