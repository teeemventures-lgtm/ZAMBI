import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";

describe("Cocoa Accounts protected API", () => {
  it("requires a session to list chats", async () => {
    const response = await SELF.fetch("https://cocoa.test/api/chats");
    expect(response.status).toBe(401);
  });
  it("requires a session to list incoming chat requests", async () => {
    const response = await SELF.fetch("https://cocoa.test/api/chat-requests/incoming");
    expect(response.status).toBe(401);
  });
  it("requires authentication before chat creation can be attempted", async () => {
    const response = await SELF.fetch("https://cocoa.test/api/chats", {
      method: "POST", headers: { "content-type": "application/json", origin: "https://cocoa.test" },
      body: JSON.stringify({ contact: "other@example.com" })
    });
    expect(response.status).toBe(401);
  });
  it("does not expose media to signed-out visitors", async () => {
    const response = await SELF.fetch(`https://cocoa.test/api/media/${"a".repeat(64)}/x%40example.com/${"b".repeat(8)}.jpg`);
    expect(response.status).toBe(401);
  });
});
