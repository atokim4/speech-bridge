import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.ts";
import { charLength, LEGACY_MODELS, MAX_INPUT_CHARS, parseJsonBody, parseSpeechRequest, RESPONSE_FORMATS } from "../src/schema.ts";

const models = new Set<string>(LEGACY_MODELS);
const ok = { model: "tts-1", input: "Hello there.", voice: "alloy" };

function fails(body: unknown): BridgeError {
  try {
    parseSpeechRequest(body, models);
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    return error as BridgeError;
  }
  throw new Error("expected a 400");
}

describe("request schema: the old /v1/audio/speech contract", () => {
  it("accepts the minimal body and fills the documented defaults (mp3, speed 1)", () => {
    expect(parseSpeechRequest(ok, models)).toEqual({
      model: "tts-1", input: "Hello there.", voice: "alloy", instructions: undefined, responseFormat: "mp3", speed: 1,
      streamFormat: undefined,
    });
  });

  it.each(LEGACY_MODELS)("accepts model %s", (model) => {
    expect(parseSpeechRequest({ ...ok, model }, models).model).toBe(model);
  });

  it.each(RESPONSE_FORMATS)("accepts response_format %s", (format) => {
    expect(parseSpeechRequest({ ...ok, response_format: format }, models).responseFormat).toBe(format);
  });

  it.each([0.25, 1, 1.5, 2.75, 4])("accepts speed %s", (speed) => {
    expect(parseSpeechRequest({ ...ok, speed }, models).speed).toBe(speed);
  });

  it.each(["audio", "sse"])("accepts stream_format %s", (format) => {
    expect(parseSpeechRequest({ ...ok, stream_format: format }, models).streamFormat).toBe(format);
  });

  it("accepts a custom voice object and instructions", () => {
    const parsed = parseSpeechRequest({ ...ok, voice: { id: "voice_1234" }, instructions: "Warm and slow." }, models);
    expect(parsed.voice).toEqual({ id: "voice_1234" });
    expect(parsed.instructions).toBe("Warm and slow.");
  });

  it("treats null optional fields as absent (some SDKs send them)", () => {
    const parsed = parseSpeechRequest({ ...ok, response_format: null, speed: null, stream_format: null, instructions: null }, models);
    expect(parsed).toMatchObject({ responseFormat: "mp3", speed: 1, streamFormat: undefined, instructions: undefined });
  });

  it("accepts exactly 4096 characters, counting code points like the old endpoint", () => {
    const input = "😀".repeat(MAX_INPUT_CHARS);
    expect(input.length).toBe(2 * MAX_INPUT_CHARS);
    expect(charLength(input)).toBe(MAX_INPUT_CHARS);
    expect(parseSpeechRequest({ ...ok, input }, models).input).toBe(input);
  });

  it.each([
    ["model", { input: "x", voice: "alloy" }],
    ["input", { model: "tts-1", voice: "alloy" }],
    ["voice", { model: "tts-1", input: "x" }],
  ])("400s with param=%s when it is missing", (param, body) => {
    const error = fails(body);
    expect(error.status).toBe(400);
    expect(error.body()).toEqual({ error: { message: `Missing required parameter: '${param}'.`,
      type: "invalid_request_error", param, code: "missing_required_parameter" } });
  });

  it.each([
    ["model", 5], ["input", ["a"]], ["voice", 7], ["instructions", 3], ["response_format", 1], ["speed", "fast"],
    ["stream_format", true],
  ])("400s with param=%s on a wrong type", (param, value) => {
    const error = fails({ ...ok, [param]: value });
    expect(error.status).toBe(400);
    expect(error.param).toBe(param);
    expect(error.code).toBe("invalid_type");
  });

  it("400s on input over 4096 characters", () => {
    const error = fails({ ...ok, input: "a".repeat(4097) });
    expect(error).toMatchObject({ status: 400, param: "input", code: "string_above_max_length" });
    expect(error.message).toContain("maximum length 4096");
    expect(error.message).toContain("length 4097");
  });

  it.each(["", "   \n"])("400s on empty input %j", (input) => {
    expect(fails({ ...ok, input })).toMatchObject({ status: 400, param: "input", code: "string_below_min_length" });
  });

  it("400s on an unknown model and lists the supported ones", () => {
    const error = fails({ ...ok, model: "tts-2" });
    expect(error).toMatchObject({ status: 400, param: "model", code: "invalid_value" });
    expect(error.message).toContain("'tts-1-hd'");
  });

  it("400s on an unknown response_format", () => {
    const error = fails({ ...ok, response_format: "ogg" });
    expect(error).toMatchObject({ param: "response_format", code: "invalid_value" });
    expect(error.message).toBe("Invalid value: 'ogg'. Supported values are: 'mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'.");
  });

  it("400s on an unknown stream_format", () => {
    expect(fails({ ...ok, stream_format: "chunked" })).toMatchObject({ param: "stream_format", code: "invalid_value" });
  });

  it.each([[0.24, "decimal_below_min_value"], [0, "decimal_below_min_value"], [4.01, "decimal_above_max_value"],
    [10, "decimal_above_max_value"]])("400s on speed %s", (speed, code) => {
    expect(fails({ ...ok, speed })).toMatchObject({ status: 400, param: "speed", code });
  });

  it("400s on speed NaN-ish values sent as numbers", () => {
    expect(fails({ ...ok, speed: Number.POSITIVE_INFINITY })).toMatchObject({ param: "speed", code: "invalid_type" });
  });

  it("400s on a voice object without an id", () => {
    expect(fails({ ...ok, voice: { name: "x" } })).toMatchObject({ param: "voice.id" });
    expect(fails({ ...ok, voice: "" })).toMatchObject({ param: "voice" });
  });

  it("400s on an unrecognized argument, like the old endpoint", () => {
    const error = fails({ ...ok, temperature: 0.7 });
    expect(error.message).toBe("Unrecognized request argument supplied: temperature");
    expect(error.param).toBe("temperature");
  });

  it.each([null, [], "text", 3])("400s when the body is not an object (%j)", (body) => {
    expect(fails(body)).toMatchObject({ status: 400, code: "invalid_json" });
  });

  it("400s on a body that is not JSON", () => {
    expect(() => parseJsonBody("{nope")).toThrow(/could not parse the JSON body/);
  });

  it("allows extra models the operator mapped", () => {
    const extra = new Set([...models, "my-tts"]);
    expect(parseSpeechRequest({ ...ok, model: "my-tts" }, extra).model).toBe("my-tts");
  });
});
