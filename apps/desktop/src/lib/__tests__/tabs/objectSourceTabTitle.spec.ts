import { describe, expect, it } from "vitest";
import { isAutoObjectSourceTabTitle, objectSourceTabTitle } from "@/lib/tabs/objectSourceTabTitle";

describe("object source tab titles", () => {
  it("labels an object tab with its name alone", () => {
    expect(objectSourceTabTitle("add_process_hierarchy")).toBe("add_process_hierarchy");
  });

  it("keeps the signature out of the label by default", () => {
    expect(objectSourceTabTitle("refresh_continuous_aggregate", "PROCEDURE", "IN regclass, IN timestamp")).toBe("refresh_continuous_aggregate");
  });

  it("appends the signature only when asked to", () => {
    expect(objectSourceTabTitle("refresh_continuous_aggregate", "PROCEDURE", "IN regclass", true)).toBe("refresh_continuous_aggregate(IN regclass)");
  });

  it("never appends a signature to a non-procedure object", () => {
    expect(objectSourceTabTitle("v_orders", "VIEW", "whatever", true)).toBe("v_orders");
  });

  it("recognises both generated title forms and the earlier (DDL) form so an old tab adopts the new label", () => {
    const source = { name: "p_load", objectType: "PROCEDURE", signature: "IN id number" };
    expect(isAutoObjectSourceTabTitle("p_load", source)).toBe(true);
    expect(isAutoObjectSourceTabTitle("p_load(IN id number)", source)).toBe(true);
    expect(isAutoObjectSourceTabTitle("p_load (DDL)", source)).toBe(true);
    expect(isAutoObjectSourceTabTitle("p_load(IN id number) (DDL)", source)).toBe(true);
    expect(isAutoObjectSourceTabTitle("Source - p_load", source)).toBe(true);
    expect(isAutoObjectSourceTabTitle("Source - p_load(IN id number)", source)).toBe(true);
  });

  it("treats a user-renamed title as custom", () => {
    expect(isAutoObjectSourceTabTitle("My loader", { name: "p_load", objectType: "PROCEDURE" })).toBe(false);
  });
});
