import { Text } from "../../../src/dto/index.js";
import { WorkflowStartTextDto } from "../fixtures/dtos.js";
import type { DtoClass } from "../../../src/dto/types.js";
import type { Slot } from "./program.js";

/** #1456: the DTOs generated programs read and write; a slot is the DTO's class name. */

export class SoundZeroDto {
  @Text({ prompt: "the zero-th value" })
  text!: string;
}
export class SoundOneDto {
  @Text({ prompt: "the first value" })
  text!: string;
}
export class SoundTwoDto {
  @Text({ prompt: "the second value" })
  text!: string;
}
export class SoundThreeDto {
  @Text({ prompt: "the third value" })
  text!: string;
}
export class SoundFourDto {
  @Text({ prompt: "the fourth value" })
  text!: string;
}

const DTOS: Readonly<Record<Slot, DtoClass>> = {
  m: WorkflowStartTextDto,
  "0": SoundZeroDto,
  "1": SoundOneDto,
  "2": SoundTwoDto,
  "3": SoundThreeDto,
  "4": SoundFourDto,
};

export const dtoOf = (slot: Slot): DtoClass => DTOS[slot];
/** The slot key the analyser and the runtime use for a program slot. */
export const slotName = (slot: Slot): string => DTOS[slot].name;
export const slotOfName = (name: string): Slot =>
  (Object.keys(DTOS) as Slot[]).find((slot) => DTOS[slot].name === name) ?? "m";
