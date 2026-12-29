import { describe, expect, it } from "vitest";

import { ApiRequestError } from "../../lib/api";
import { canSendAgain } from "./unsentMessage";

const refused = (status: number, code = "x") => new ApiRequestError(status, code, "");

describe("canSendAgain (issue #1397)", () => {
  it.each([
    ["no answer", refused(0, "network_error")],
    ["a server failure", refused(502, "invalid_send_response")],
    ["the check is down", refused(503, "link_check_unavailable")],
    ["too many", refused(429)],
    ["a session being renewed", refused(401)],
    ["something unknown", new Error("?")],
  ])("%s may pass", (_name, error) => expect(canSendAgain(error)).toBe(true));

  it.each([
    ["no permission", refused(403)],
    ["gone", refused(404)],
    ["a blocked link", refused(422, "malicious_url")],
    ["a check that ended without a verdict", refused(503, "link_check_inconclusive")],
    ["another operation under this key", refused(409)],
  ])("%s is final", (_name, error) => expect(canSendAgain(error)).toBe(false));
});
