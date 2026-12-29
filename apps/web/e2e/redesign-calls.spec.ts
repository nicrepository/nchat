import { expect, test, type Page } from "@playwright/test";

import {
  CURRENT_USER_ID,
  OTHER_USER_ID,
  createScenario,
  installMessagingMocks,
} from "./helpers/messagingApi";

/**
 * The calls with the redesign on (issue #1388). The life of a call has its
 * suites with the current look; this one holds what only a browser can tell:
 * where things land on the screen.
 */

const CALL_ID = "7c1d8b63-0e4f-4a72-9b3c-2d5e6f708192";
const AT = "2026-01-05T12:00:00.000Z";

const callEvent = (status: "ringing" | "active", target: object) => ({
  type: status === "ringing" ? "call.ringing" : "call.accepted",
  event_id: `${CALL_ID}-1`,
  ...target,
  call: {
    call_id: CALL_ID,
    request_id: "e2e-request",
    caller_id: OTHER_USER_ID,
    callee_id: CURRENT_USER_ID,
    call_type: "video",
    status,
    version: 1,
    created_at: AT,
    occurred_at: AT,
    expires_at: "2026-01-05T12:05:00.000Z",
    ...(status === "active" ? { accepted_at: AT, ...target } : {}),
  },
});

async function openDM(page: Page, targetId: string, call?: Record<string, unknown>) {
  const scenario = createScenario({
    kind: "dm",
    targetId,
    targetName: "Ana Prado",
    messages: [],
  });
  await installMessagingMocks(
    page,
    scenario,
    call ? { knownCalls: [{ callId: CALL_ID, event: call }] } : {},
  );
  await page.route("**/api/media/media/livekit/token", () => {});
  await page.goto(`/chat/dm/${targetId}?visual=novo`);
  await expect(page.getByTestId("chat-shell")).toBeVisible();
}

test("on a phone a ringing call takes the width and leaves the conversation in reach", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openDM(page, "redesign-call-ring");
  const event = callEvent("ringing", { target_type: "user", target_id: CURRENT_USER_ID });
  type Emitter = { __e2eEmitWebSocketEvent?: (value: unknown) => void };
  await page.waitForFunction(() => !!(window as unknown as Emitter).__e2eEmitWebSocketEvent);
  await page.evaluate(
    (value) => (window as unknown as Emitter).__e2eEmitWebSocketEvent!(value),
    event,
  );

  const ringing = page.getByRole("dialog", { name: "Chamada recebida" });
  await expect(ringing).toBeVisible();
  const box = (await ringing.boundingBox())!;
  expect(box.width).toBeGreaterThan(330);
  // The card waits for the server to leave: the composer must not wait with it.
  const composer = page.getByTestId("chat-composer-box");
  expect(box.y + box.height).toBeLessThan((await composer.boundingBox())!.y);
  await expect(ringing.getByText("Sua câmera liga ao atender")).toBeInViewport({ ratio: 1 });
  for (const name of [/^Recusar/, /^Atender/]) {
    const button = ringing.getByRole("button", { name });
    await expect(button).toBeInViewport({ ratio: 1 });
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});

for (const width of [1440, 360]) {
  test(`at ${width}px the call's settings open clear of its controls`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    const target = { target_type: "dm", target_id: "redesign-call-screen" };
    await openDM(page, "redesign-call-screen", callEvent("active", target));
    await page.goto(`/call/${CALL_ID}?visual=novo`);

    const controls = page.getByLabel("Controles da chamada");
    const buttons = controls.getByRole("button");
    await expect(buttons).toHaveCount(5);
    for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 1 });

    await controls.getByRole("button", { name: /^Ajustes/ }).click();
    const panel = page.getByRole("dialog", { name: "Configurações de áudio e vídeo" });
    await expect(panel).toBeInViewport({ ratio: 1 });
    const [panelBox, controlsBox] = [
      await panel.boundingBox(),
      await buttons.first().boundingBox(),
    ];
    expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(controlsBox!.y);
    await page.keyboard.press("Escape");
    await expect(controls.getByRole("button", { name: /^Ajustes/ })).toBeFocused();
  });
}
