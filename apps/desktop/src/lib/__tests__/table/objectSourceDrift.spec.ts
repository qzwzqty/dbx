import { describe, expect, it } from "vitest";
import { normalizeObjectSourceForComparison, objectSourceContentChanged, objectSourceFingerprint, objectSourceMatchesBaseline } from "@/lib/table/objectSourceDrift";

describe("object source drift comparison", () => {
  it("normalizes CRLF and trailing whitespace like the backend", () => {
    expect(normalizeObjectSourceForComparison("a  \r\nb\t\r\n")).toBe("a\nb");
    expect(objectSourceContentChanged("a\r\nb  ", "a\nb")).toBe(false);
  });

  it("detects genuine source changes", () => {
    expect(objectSourceContentChanged("CREATE VIEW v AS SELECT 1;", "CREATE VIEW v AS SELECT 2;")).toBe(true);
    expect(objectSourceContentChanged("a\nb", "a\nb\nc")).toBe(true);
  });

  it("matches persisted fingerprints using normalized content", () => {
    const baseline = { fingerprint: objectSourceFingerprint("CREATE VIEW v AS SELECT 1;") };
    expect(objectSourceMatchesBaseline(baseline, "CREATE VIEW v AS SELECT 1;  \r\n")).toBe(true);
    expect(objectSourceMatchesBaseline(baseline, "CREATE VIEW v AS SELECT 2;")).toBe(false);
  });
});
