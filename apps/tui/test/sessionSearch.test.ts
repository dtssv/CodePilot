import { describe, expect, it } from "vitest";
import { filterSessions, fuzzyMatch, parseSearchQuery, scoreSession } from "../src/ui/sessionSearch.js";

const T = (id: string, title: string, cwd = "/work/proj", corpus = "") => ({
  id,
  title,
  cwd,
  corpus,
});

describe("parseSearchQuery", () => {
  it("splits bare tokens and quoted phrases", () => {
    const q = parseSearchQuery('nginx "config file" setup');
    expect(q.mode).toBe("tokens");
    expect(q.tokens).toEqual([
      { kind: "fuzzy", value: "nginx" },
      { kind: "phrase", value: "config file" },
      { kind: "fuzzy", value: "setup" },
    ]);
  });
  it("re: prefix switches to regex mode; invalid regex reports error", () => {
    expect(parseSearchQuery("re:^foo").regex).toBeInstanceOf(RegExp);
    expect(parseSearchQuery("re:[").error).toBeTruthy();
  });
});

describe("fuzzyMatch", () => {
  it("matches subsequences in order and rejects out-of-order", () => {
    expect(fuzzyMatch("abc", "aXbXc").matches).toBe(true);
    expect(fuzzyMatch("abc", "cba").matches).toBe(false);
  });
  it("contiguous beats scattered", () => {
    const contiguous = fuzzyMatch("nginx", "nginx setup").score;
    const scattered = fuzzyMatch("nginx", "nxgxixnxgx").score;
    expect(contiguous).toBeLessThan(scattered);
  });
});

describe("scoreSession", () => {
  it("exact title hit outranks corpus hit which outranks scattered fuzzy", () => {
    const q = parseSearchQuery("auth");
    const inTitle = scoreSession(T("a1", "auth refactor"), q)!;
    const inCorpus = scoreSession(T("a2", "misc", "/w", "fixed the auth bug"), q)!;
    const fuzzy = scoreSession(T("a3", "a utility though"), q)!;
    expect(inTitle).toBeLessThan(inCorpus);
    expect(inCorpus).toBeLessThan(fuzzy);
  });
  it("AND semantics: one failing token eliminates the session", () => {
    const q = parseSearchQuery("auth zzzzz");
    expect(scoreSession(T("a1", "auth refactor"), q)).toBeUndefined();
  });
  it("regex mode matches corpus; regex error matches nothing", () => {
    expect(scoreSession(T("a1", "misc", "/w", "error code 42"), parseSearchQuery("re:code 4"))).toBeDefined();
    expect(scoreSession(T("a1", "anything"), parseSearchQuery("re:["))).toBeUndefined();
  });
  it("phrase tokens match across whitespace differences in corpus", () => {
    const t = T("a1", "misc", "/w", "the config   file\nlives here");
    expect(scoreSession(t, parseSearchQuery('"config file"'))).toBeDefined();
  });
});

describe("filterSessions", () => {
  it("empty query preserves input order exactly", () => {
    const list = [T("z", "zeta"), T("a", "alpha")];
    expect(filterSessions(list, "").sessions.map((s) => s.id)).toEqual(["z", "a"]);
  });
  it("query sorts by score", () => {
    const list = [T("a1", "misc", "/w", "auth in corpus"), T("a2", "auth title")];
    expect(filterSessions(list, "auth").sessions[0]!.id).toBe("a2");
  });
});
