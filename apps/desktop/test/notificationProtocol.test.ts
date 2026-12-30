import { describe, expect, it } from "vitest";
import {
  buildWindowsToastXml,
  escapeXml,
  findNotificationUri,
  notificationEventUri,
  parseNotificationUri,
} from "../src/notificationProtocol.js";

describe("desktop notification protocol", () => {
  it("round-trips click and action URIs", () => {
    const click = notificationEventUri({ kind: "click", id: "codepilot-permission-p1" });
    expect(parseNotificationUri(click)).toEqual({ kind: "click", id: "codepilot-permission-p1" });
    const action = notificationEventUri({ kind: "action", id: "codepilot-permission-p1", actionId: "allow" });
    expect(parseNotificationUri(action)).toEqual({
      kind: "action",
      id: "codepilot-permission-p1",
      actionId: "allow",
    });
  });

  it("rejects foreign schemes, missing ids, and malformed uris", () => {
    expect(parseNotificationUri("https://example.com/event?kind=click&id=x")).toBeUndefined();
    expect(parseNotificationUri("codepilot-notify://event?kind=click")).toBeUndefined();
    expect(parseNotificationUri("codepilot-notify://event?kind=action&id=x")).toBeUndefined();
    expect(parseNotificationUri("not a uri")).toBeUndefined();
  });

  it("finds the notification URI among process launch arguments", () => {
    const uri = notificationEventUri({ kind: "action", id: "n1", actionId: "deny" });
    expect(findNotificationUri(["CodePilot Agent.exe", "--flag", uri])).toBe(uri);
    expect(findNotificationUri(["CodePilot Agent.exe", "/some/folder"])).toBeUndefined();
  });

  it("builds escaped Windows toast XML with action buttons", () => {
    const xml = buildWindowsToastXml({
      id: "codepilot-permission-p1",
      title: "Fix <script> & tests",
      body: 'Need approval for "bash"',
      actions: [
        { id: "allow", text: "Allow once" },
        { id: "deny", text: "Deny" },
      ],
    });
    expect(xml).toContain("<toast launch=\"codepilot-notify://event?kind=click&amp;id=codepilot-permission-p1\"");
    expect(xml).toContain("Fix &lt;script&gt; &amp; tests");
    expect(xml).toContain("Need approval for &quot;bash&quot;");
    expect(xml).toContain('<action content="Allow once"');
    expect(xml).toContain('content="Deny"');
    expect(xml).toContain("kind=action&amp;id=codepilot-permission-p1&amp;action=allow");
    expect(xml).toContain("kind=action&amp;id=codepilot-permission-p1&amp;action=deny");
    expect(xml.endsWith("</toast>")).toBe(true);
  });

  it("omits the actions block for plain notifications and escapes attributes", () => {
    const xml = buildWindowsToastXml({ id: "turn", title: "T", body: "B" });
    expect(xml).not.toContain("<actions>");
    expect(escapeXml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&apos;");
  });
});
