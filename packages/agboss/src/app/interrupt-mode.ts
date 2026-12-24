import { invalidDto } from "../dto/errors.js";
import { InterruptMode } from "./interrupt-types.js";

const MODES: ReadonlySet<unknown> = new Set(Object.values(InterruptMode));

/**
 * The mode an interrupt asks for, checked before it is acted on or stored (#1626): anything but the two of
 * `InterruptMode` is `ValidationError.DtoInvalid`. A text that merely resembles the gentle mode would otherwise abort the
 * step in flight, and stored it could not be read back.
 */
export function checkedInterruptMode(dto: string, mode: unknown): InterruptMode {
  if (!MODES.has(mode))
    throw invalidDto({
      dto,
      issues: [{ path: "mode", reason: `mode is ${Object.values(InterruptMode).join(" or ")}` }],
    });
  return mode as InterruptMode;
}
