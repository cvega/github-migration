import { describe, expect, test } from "bun:test";

(globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
const { ConfirmAction } = await import("./confirm-action.svelte");

describe("ConfirmAction", () => {
  test("opens with or without the previous failure", () => {
    const action = new ConfirmAction("Request failed");
    action.error = "Earlier failure";
    action.show();
    expect(action.open).toBe(true);
    expect(action.error).toBe("Earlier failure");
    action.close();
    expect(action.open).toBe(false);
    action.show({ clearError: true });
    expect(action.error).toBe("");
  });

  test("tracks the request and keeps the dialog's open state to the request", async () => {
    const action = new ConfirmAction("Request failed");
    action.show();
    action.error = "Earlier failure";
    let seen: { submitting: boolean; error: string } | undefined;
    await action.submit(async () => {
      seen = { submitting: action.submitting, error: action.error };
      action.close();
      return null;
    });
    expect(seen).toEqual({ submitting: true, error: "" });
    expect(action.submitting).toBe(false);
    expect(action.open).toBe(false);
    expect(action.error).toBe("");
  });

  test("shows the reason a request reports", async () => {
    const action = new ConfirmAction("Request failed");
    action.show();
    await action.submit(async () => "HTTP 409");
    expect(action.error).toBe("HTTP 409");
    expect(action.open).toBe(true);
    expect(action.submitting).toBe(false);
  });

  test("shows a thrown error's message, or names the action", async () => {
    const action = new ConfirmAction("Cancellation request failed");
    await action.submit(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(action.error).toBe("Failed to fetch");
    await action.submit(async () => {
      throw "offline";
    });
    expect(action.error).toBe("Cancellation request failed");
    expect(action.submitting).toBe(false);
  });
});
