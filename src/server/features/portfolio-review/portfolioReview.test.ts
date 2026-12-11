import { describe, expect, it } from "vitest";
import {
  defaultDueAt,
  nextDueAt,
  cadenceGeneratesVerdicts,
} from "@/shared/portfolio-review";
import {
  matchProject,
  parseReviewCadence,
  parseTelegramCommand,
} from "@/server/features/telegram/commands";

describe("portfolio cadence math", () => {
  it("advances each cadence by its length", () => {
    const from = "2026-01-01T00:00:00.000Z";
    expect(nextDueAt("monthly", from)).toBe("2026-01-31T00:00:00.000Z");
    expect(nextDueAt("quarterly", from)).toBe("2026-04-02T00:00:00.000Z");
    expect(nextDueAt("half_yearly", from)).toBe("2026-07-03T00:00:00.000Z");
    expect(nextDueAt("annually", from)).toBe("2027-01-01T00:00:00.000Z");
  });

  it("stagger first-run dates per cadence", () => {
    const now = "2026-12-11T00:00:00.000Z";
    expect(defaultDueAt("monthly", now)).toBe("2026-12-18T00:00:00.000Z");
    expect(defaultDueAt("quarterly", now)).toBe("2027-01-10T00:00:00.000Z");
  });

  it("quarterly and above generate verdicts; monthly does not", () => {
    expect(cadenceGeneratesVerdicts("monthly")).toBe(false);
    expect(cadenceGeneratesVerdicts("quarterly")).toBe(true);
    expect(cadenceGeneratesVerdicts("half_yearly")).toBe(true);
    expect(cadenceGeneratesVerdicts("annually")).toBe(true);
    expect(cadenceGeneratesVerdicts("manual")).toBe(true);
  });
});

describe("telegram commands", () => {
  it("parses commands with @Bot suffixes and args", () => {
    expect(parseTelegramCommand("/review japan-like quarterly")).toEqual({
      name: "review",
      args: ["japan-like", "quarterly"],
    });
    expect(parseTelegramCommand("/runs@dramasub_bot dramadbs")).toEqual({
      name: "runs",
      args: ["dramadbs"],
    });
    expect(parseTelegramCommand("/projects")).toEqual({
      name: "projects",
      args: [],
    });
    expect(parseTelegramCommand("/nonsense x")).toEqual({
      name: "unknown",
      args: ["x"],
    });
    expect(parseTelegramCommand(undefined).name).toBe("help");
  });

  it("validates cadence arguments", () => {
    expect(parseReviewCadence("quarterly")).toBe("quarterly");
    expect(parseReviewCadence(undefined)).toBe("manual");
    expect(parseReviewCadence("weekly")).toBeNull();
  });

  it("matches projects by domain (protocol-insensitive) or name", () => {
    const projects = [
      { id: "1", name: "Japan Like", domain: "japan-like.com" },
      { id: "2", name: "DramaSub", domain: "dramasub.app" },
    ];
    expect(matchProject(projects, "https://japan-like.com/")?.id).toBe("1");
    expect(matchProject(projects, "dramasub.app")?.id).toBe("2");
    expect(matchProject(projects, "Japan Like")?.id).toBe("1");
    expect(matchProject(projects, "missing")).toBeNull();
    expect(matchProject(projects, "")).toBeNull();
  });
});
