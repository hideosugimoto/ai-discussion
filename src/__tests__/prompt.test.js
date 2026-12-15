import { describe, it, expect } from "vitest";
import { buildPrompt } from "../prompt";

describe("buildPrompt", () => {
  it("round 1 includes topic and 300 char instruction", () => {
    const { sys, user } = buildPrompt("claude", "AIの未来", "", [], 1, "");
    expect(sys).toContain("Claude");
    expect(sys).toContain("250〜350字");
    expect(user).toContain("AIの未来");
  });

  it("round 2+ includes 200 char instruction", () => {
    const history = [{ messages: [
      { modelId: "claude", text: "Claudeの意見" },
      { modelId: "chatgpt", text: "ChatGPTの意見" },
      { modelId: "gemini", text: "Geminiの意見" },
    ]}];
    const { sys, user } = buildPrompt("chatgpt", "AIの未来", "", history, 2, "");
    expect(sys).toContain("200〜300字");
    expect(user).toContain("これまでの議論");
  });

  it("includes profile when provided", () => {
    const { sys } = buildPrompt("gemini", "テスト", "エンジニア、30代", [], 1, "");
    expect(sys).toContain("エンジニア、30代");
    expect(sys).toContain("質問者のプロフィール");
  });

  it("excludes profile when empty", () => {
    const { sys } = buildPrompt("gemini", "テスト", "", [], 1, "");
    expect(sys).not.toContain("質問者のプロフィール");
  });

  it("includes user intervention", () => {
    const { user } = buildPrompt("claude", "テスト", "", [], 2, "もっと具体的に");
    expect(user).toContain("もっと具体的に");
    expect(user).toContain("司会者");
  });

  it("truncates long topic to 2000 chars", () => {
    const longTopic = "あ".repeat(3000);
    const { user } = buildPrompt("claude", longTopic, "", [], 1, "");
    expect(user).not.toContain("あ".repeat(3000));
  });

  it("truncates long profile to 5000 chars", () => {
    const longProfile = "x".repeat(6000);
    const { sys } = buildPrompt("claude", "テスト", longProfile, [], 1, "");
    expect(sys).not.toContain("x".repeat(6000));
    expect(sys).toContain("x".repeat(5000));
  });

  it("throws for unknown model", () => {
    expect(() => buildPrompt("unknown", "テスト", "", [], 1, "")).toThrow("Unknown model");
  });

  it("debate mode includes 反論 instruction", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "debate");
    expect(sys).toContain("立場を明確");
  });

  it("brainstorm mode includes アイデア instruction", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "brainstorm");
    expect(sys).toContain("自由なアイデア");
  });

  it("factcheck mode includes 根拠 instruction", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "factcheck");
    expect(sys).toContain("事実・データ・根拠");
  });

  it("consensus mode round 1 builds toward agreement", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "consensus");
    expect(sys).toContain("合意の土台");
  });

  it("consensus mode round 2+ seeks a third option / conditional agreement", () => {
    const history = [{ round: 1, messages: [{ modelId: "chatgpt", text: "意見A" }] }];
    const { sys } = buildPrompt("claude", "テスト", "", history, 2, "", "consensus");
    expect(sys).toContain("第三案");
  });

  it("decision mode round 1 evaluates options on criteria", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "decision");
    expect(sys).toContain("評価軸");
    expect(sys).toContain("暫定推奨");
  });

  it("decision mode round 2+ surfaces trade-offs", () => {
    const history = [{ round: 1, messages: [{ modelId: "chatgpt", text: "選択肢A" }] }];
    const { sys } = buildPrompt("claude", "テスト", "", history, 2, "", "decision");
    expect(sys).toContain("トレードオフ");
  });

  it("conclusion mode round 1 acts as neutral recorder", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "conclusion");
    expect(sys).toContain("中立的な記録者");
    expect(sys).toContain("論点");
    expect(sys).toContain("暫定結論");
  });

  it("conclusion mode round 2 synthesizes 3 AIs into single conclusion", () => {
    const history = [{ messages: [
      { modelId: "claude", text: "Claudeの意見" },
      { modelId: "chatgpt", text: "ChatGPTの意見" },
      { modelId: "gemini", text: "Geminiの意見" },
    ]}];
    const { sys } = buildPrompt("claude", "テスト", "", history, 2, "", "conclusion");
    expect(sys).toContain("中立的な記録者");
    expect(sys).toContain("合意できる点");
    expect(sys).toContain("意見が分かれる点");
    expect(sys).toContain("最終結論");
  });

  it("unknown discussion mode falls back to standard", () => {
    const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "invalid");
    expect(sys).toContain("250〜350字");
  });

  it("names other models correctly for each AI", () => {
    const { sys: claudeSys } = buildPrompt("claude", "テスト", "", [], 1, "");
    expect(claudeSys).toContain("ChatGPTとGemini");

    const { sys: chatgptSys } = buildPrompt("chatgpt", "テスト", "", [], 1, "");
    expect(chatgptSys).toContain("ClaudeとGemini");
  });

  // ── contextDiscussions (Phase 1) ──────────────────────────
  describe("contextDiscussions injection", () => {
    const goodSummary = {
      agreements: [{ point: "AIは人間を補助する" }, { point: "倫理が重要" }],
      disagreements: [{ point: "雇用への影響" }],
      unresolved: [{ point: "規制の主体" }],
    };

    it("injects past discussion summary into system prompt", () => {
      const ctx = [{ id: "1", topic: "前回のAI議論", summaries: [goodSummary] }];
      const { sys } = buildPrompt("claude", "今回の議題", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).toContain("質問者の過去の関連議論");
      expect(sys).toContain("前回のAI議論");
      expect(sys).toContain("AIは人間を補助する");
      expect(sys).toContain("雇用への影響");
      expect(sys).toContain("規制の主体");
    });

    it("excludes context section when contextDiscussions is empty or undefined", () => {
      const { sys: a } = buildPrompt("claude", "テスト", "", [], 1, "");
      const { sys: b } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", []);
      const { sys: c } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", null);
      expect(a).not.toContain("質問者の過去の関連議論");
      expect(b).not.toContain("質問者の過去の関連議論");
      expect(c).not.toContain("質問者の過去の関連議論");
    });

    it("limits context to maximum 3 discussions", () => {
      const ctx = Array.from({ length: 5 }, (_, i) => ({
        id: String(i),
        topic: `TOPIC_ALPHA_${i}`,
        summaries: [goodSummary],
      }));
      const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).toContain("TOPIC_ALPHA_0");
      expect(sys).toContain("TOPIC_ALPHA_1");
      expect(sys).toContain("TOPIC_ALPHA_2");
      expect(sys).not.toContain("TOPIC_ALPHA_3");
      expect(sys).not.toContain("TOPIC_ALPHA_4");
    });

    it("uses the latest non-error summary when multiple rounds exist", () => {
      const ctx = [{
        id: "1",
        topic: "T",
        summaries: [
          { agreements: [{ point: "古い合意" }], disagreements: [], unresolved: [] },
          { error: true },
          { agreements: [{ point: "新しい合意" }], disagreements: [], unresolved: [] },
        ],
      }];
      const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).toContain("新しい合意");
      expect(sys).not.toContain("古い合意");
    });

    it("falls back to placeholder when no usable summary exists", () => {
      const ctx = [{ id: "1", topic: "要約なし議論", summaries: [{ error: true }] }];
      const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).toContain("要約なし議論");
      expect(sys).toContain("要約なし");
    });

    it("truncates very long topic in context to prevent prompt bloat", () => {
      const longTopic = "あ".repeat(200);
      const ctx = [{ id: "1", topic: longTopic, summaries: [goodSummary] }];
      const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).not.toContain("あ".repeat(200));
      expect(sys).toContain("…"); // truncation marker
    });

    it("limits each summary section to 3 items in context", () => {
      const ctx = [{
        id: "1",
        topic: "T",
        summaries: [{
          agreements: Array.from({ length: 10 }, (_, i) => ({ point: `合意${i}` })),
          disagreements: [],
          unresolved: [],
        }],
      }];
      const { sys } = buildPrompt("claude", "テスト", "", [], 1, "", "standard", null, "", ctx);
      expect(sys).toContain("合意0");
      expect(sys).toContain("合意1");
      expect(sys).toContain("合意2");
      expect(sys).not.toContain("合意3");
    });
  });

  // ── attachments (Phase 2) ──────────────────────────────────
  describe("attachments injection", () => {
    const att = [
      { id: "1", name: "spec.md", size: 100, ext: "md", text: "添付の本文ABC" },
      { id: "2", name: "data.csv", size: 200, ext: "csv", text: "CSV内容XYZ" },
    ];

    it("injects attachments block into the user message", () => {
      const { user } = buildPrompt(
        "claude", "議題", "", [], 1, "", "standard", null, "", [], [], null, att
      );
      expect(user).toContain("【添付ファイル】");
      expect(user).toContain("==== spec.md ====");
      expect(user).toContain("添付の本文ABC");
      expect(user).toContain("==== data.csv ====");
    });

    it("places attachments between topic and history", () => {
      const { user } = buildPrompt(
        "claude", "議題X", "", [], 1, "", "standard", null, "", [], [], null, att
      );
      const topicIdx  = user.indexOf("【議題】");
      const attachIdx = user.indexOf("【添付ファイル】");
      const promptIdx = user.indexOf("あなた（Claude）");
      expect(topicIdx).toBeGreaterThanOrEqual(0);
      expect(attachIdx).toBeGreaterThan(topicIdx);
      expect(promptIdx).toBeGreaterThan(attachIdx);
    });

    it("omits attachments block when none provided (backward compatible)", () => {
      const { user: a } = buildPrompt("claude", "テスト", "", [], 1, "");
      const { user: b } = buildPrompt(
        "claude", "テスト", "", [], 1, "", "standard", null, "", [], [], null, []
      );
      const { user: c } = buildPrompt(
        "claude", "テスト", "", [], 1, "", "standard", null, "", [], [], null, undefined
      );
      expect(a).not.toContain("【添付ファイル】");
      expect(b).not.toContain("【添付ファイル】");
      expect(c).not.toContain("【添付ファイル】");
    });
  });

  // ── cache-aware user split (Phase 3) ───────────────────────
  describe("userCachePrefix / userVariable split", () => {
    it("returns prefix + variable that concatenate to user", () => {
      const { user, userCachePrefix, userVariable } = buildPrompt(
        "claude", "議題", "", [], 1, ""
      );
      expect(typeof userCachePrefix).toBe("string");
      expect(typeof userVariable).toBe("string");
      expect(userCachePrefix + userVariable).toBe(user);
    });

    it("includes the topic and attachments in the cacheable prefix", () => {
      const att = [{ id: "1", name: "doc.md", size: 100, ext: "md", text: "添付本文" }];
      const { userCachePrefix, userVariable } = buildPrompt(
        "claude", "議題X", "", [], 1, "", "standard", null, "", [], [], null, att
      );
      expect(userCachePrefix).toContain("【議題】議題X");
      expect(userCachePrefix).toContain("【添付ファイル】");
      expect(userCachePrefix).toContain("添付本文");
      // History/intervention/closing belong in the variable part
      expect(userVariable).not.toContain("添付本文");
      expect(userVariable).toContain("あなた（Claude）");
    });

    it("keeps history and intervention in the variable suffix", () => {
      const history = [{ messages: [{ modelId: "claude", text: "R1Claude" }] }];
      const { userCachePrefix, userVariable } = buildPrompt(
        "claude", "議題", "", history, 2, "もっと詳しく", "standard"
      );
      expect(userCachePrefix).not.toContain("R1Claude");
      expect(userCachePrefix).not.toContain("司会者");
      expect(userVariable).toContain("R1Claude");
      expect(userVariable).toContain("もっと詳しく");
    });
  });

  // ── native search mode (searchMode === "native") ───────────
  describe("native search mode", () => {
    const searchContext = { results: [{ title: "T1", url: "http://example.com/1", snippet: "事実A" }] };

    it("adds the native search instruction to sys when nativeSearch is true", () => {
      const { sys } = buildPrompt(
        "claude", "議題", "", [], 1, "", "standard", null, "", [], [], null, null, null, true
      );
      expect(sys).toContain("【Web検索】");
      expect(sys).toContain("【推測】");
    });

    it("omits the native instruction when nativeSearch is falsy (backward compatible)", () => {
      const { sys: off } = buildPrompt("claude", "議題", "", [], 1, "");
      const { sys: explicitFalse } = buildPrompt(
        "claude", "議題", "", [], 1, "", "standard", null, "", [], [], null, null, null, false
      );
      expect(off).not.toContain("【Web検索】");
      expect(explicitFalse).not.toContain("【Web検索】");
    });

    it("suppresses the shared search block in native mode even if searchContext is passed", () => {
      const { user } = buildPrompt(
        "claude", "議題", "", [], 1, "", "standard", null, "", [], [], null, null, searchContext, true
      );
      expect(user).not.toContain("【最新のWeb検索結果");
      expect(user).not.toContain("事実A");
    });

    it("still injects the shared search block when not native", () => {
      const { user } = buildPrompt(
        "claude", "議題", "", [], 1, "", "standard", null, "", [], [], null, null, searchContext, false
      );
      expect(user).toContain("【最新のWeb検索結果");
      expect(user).toContain("事実A");
    });
  });
});

// gemini-3.8-flash appends its own character tally — "（341字）" — to the
// visible answer unless the prompt forbids it. Measured 2026-12-14 against the
// live API with this exact prompt: 14/14 Gemini turns leaked a count without
// the sentence, 0/14 with it; Claude Opus 5.5 and GPT-6.2 Sol leaked in
// neither condition. These tests pin the sentence into every panel mode so a
// future prompt edit cannot silently drop it and put the tally back in front
// of users.
describe("character-count suppression", () => {
  const NO_COUNT = "文字数や字数のカウントを本文に書かないでください。";
  // Every mode whose instruction is built from QUALITY_GUIDE. "research" is
  // deliberately absent: it is a work order with no character budget (see the
  // 調査モード comment in prompt.js), so the guide does not apply to it.
  const PANEL_MODES = [
    "standard", "debate", "brainstorm",
    "factcheck", "consensus", "decision", "conclusion",
  ];

  for (const mode of PANEL_MODES) {
    for (const round of [1, 2]) {
      it(`${mode} round ${round} forbids printing a character count`, () => {
        const history = round === 1 ? [] : [{ messages: [
          { modelId: "claude", text: "a" },
          { modelId: "chatgpt", text: "b" },
          { modelId: "gemini", text: "c" },
        ]}];
        const { sys } = buildPrompt("gemini", "議題", "", history, round, "", mode);
        expect(sys).toContain(NO_COUNT);
      });
    }
  }

  it("keeps the sentence last, where it was measured", () => {
    const { sys } = buildPrompt("gemini", "議題", "", [], 1, "", "standard");
    expect(sys.endsWith(NO_COUNT)).toBe(true);
  });

  it("states it once, not once per mode fragment", () => {
    const { sys } = buildPrompt("gemini", "議題", "", [], 1, "", "standard");
    expect(sys.split(NO_COUNT).length - 1).toBe(1);
  });

  it("leaves research mode out of it", () => {
    // Not an oversight: research rounds carry no character budget at all, so
    // there is no tally to suppress. Pinned so the exclusion stays deliberate.
    const { sys } = buildPrompt("gemini", "議題", "", [], 1, "", "research");
    expect(sys).not.toContain(NO_COUNT);
  });
});
