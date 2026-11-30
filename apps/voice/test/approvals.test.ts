import { describe, expect, it } from "vitest";
import { matchDecision } from "../src/approvals.js";
import { lines, spokenLanguage } from "../src/phrases.js";

describe("matchDecision", () => {
  it.each([
    ["Yes", "approve"], ["yeah go ahead", "approve"], ["Okay.", "approve"], ["sure, do it", "approve"],
    ["ஆமா", "approve"], ["சரி பண்ணு", "approve"], ["aama", "approve"], ["seri pannunga", "approve"],
    ["हाँ", "approve"], ["ठीक है", "approve"], ["haan kar do", "approve"], ["theek hai", "approve"],
    ["అవును", "approve"], ["సరే", "approve"], ["avunu", "approve"],
    ["No", "reject"], ["no, stop", "reject"], ["don't", "reject"], ["not now", "reject"], ["cancel it", "reject"],
    ["வேண்டாம்", "reject"], ["இல்ல", "reject"], ["vendaam", "reject"], ["venam", "reject"],
    ["नहीं", "reject"], ["मत करो", "reject"], ["nahi", "reject"], ["rehne do", "reject"],
    ["వద్దు", "reject"], ["లేదు", "reject"], ["vaddu", "reject"],
    // A yes inside a no is a no.
    ["don't do it", "reject"], ["please do not proceed", "reject"], ["mat karo", "reject"], ["பண்ணாதே", "reject"], ["చేయకు", "reject"],
  ] as const)("%s → %s", (said, decision) => {
    expect(matchDecision(said)).toBe(decision);
  });

  it("asks again unless the answer is clear", () => {
    for (const said of ["", "hmm", "maybe", "what was that", "yes no", "okay wait", "ஆமா வேண்டாம்", "haan nahi"]) {
      expect(matchDecision(said)).toBeNull();
    }
  });

  it("matches whole words only", () => {
    expect(matchDecision("know")).toBeNull();
    expect(matchDecision("yesterday")).toBeNull();
    expect(matchDecision("stopwatch")).toBeNull();
  });

  it("treats a long reply as a new request, not an answer", () => {
    expect(matchDecision("yes and then also open the weather page for Chennai please")).toBeNull();
  });
});

describe("spoken language", () => {
  it("speaks what was detected when it can, and Indian English otherwise", () => {
    expect(spokenLanguage("ta-IN")).toBe("ta-IN");
    expect(spokenLanguage("hi")).toBe("hi-IN");
    expect(spokenLanguage("TE-in")).toBe("te-IN");
    expect(spokenLanguage("en-US")).toBe("en-IN");
    expect(spokenLanguage("ur-IN")).toBe("en-IN");
    expect(spokenLanguage("unknown")).toBe("en-IN");
    expect(spokenLanguage(null)).toBe("en-IN");
  });

  it("has every line in Tamil, Hindi and Telugu, and English for the rest", () => {
    for (const language of ["ta-IN", "hi-IN", "te-IN"]) {
      const said = lines(language);
      expect(said).not.toBe(lines("en-IN"));
      expect(said.ask("example.com")).toContain("example.com");
      expect(said.ask("")).not.toMatch(/^\s|  /);
      expect(said.working.length).toBeGreaterThan(0);
    }
    expect(lines("kn-IN")).toBe(lines("en-IN"));
  });
});
