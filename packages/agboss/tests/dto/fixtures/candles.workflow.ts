import { Float, Integer, List, Text } from "../../../src/dto/index.js";
import { PiiAction } from "../../../src/index.js";
import {
  Action,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  Ttl,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart } from "../../helpers/flow.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../src/units/index.js";

/** What the sizing action read of the series each run: every bar, as the scope held it. */
export const read = { bars: 0, volume: 0, first: 0, last: 0, isHydrated: false };

export class CandleDto {
  @Integer({ prompt: "the minute, seconds since the epoch" })
  t!: number;

  @Float({ prompt: "the close" })
  c!: number;

  @Float({ prompt: "the volume" })
  v!: number;

  @Text({ prompt: "whose order it was", sensitive: PiiAction.mask(), optional: true })
  account?: string;
}

/** A week of minute bars: the field is a megabyte, and observers show it as its summary. */
export class CandleSeriesDto {
  @Text({ prompt: "the symbol" })
  symbol!: string;

  @List(CandleDto, { prompt: "the bars", observability: "summary" })
  candles!: CandleDto[];

  @Text({ prompt: "a note a run keeps whole", optional: true })
  note?: string;
}

export class SizingDto {
  @Text({ prompt: "the symbol" })
  symbol!: string;

  @Integer({ prompt: "how many bars were read" })
  bars!: number;

  @Float({ prompt: "the volume read" })
  volume!: number;
}

@WorkflowStart({ name: "candle-workflow-start", description: "A series", input: { series: CandleSeriesDto } })
export class CandleStart {}

/** Reads every bar the start carried: the field is whole in the scope, whatever observers show. */
@Action({
  timeout: hours(1),
  name: "position-sizing-action",
  description: "Sizes a position from every bar",
  effect: "read-only",
  input: { series: CandleSeriesDto },
  output: SizingDto,
})
export class PositionSizing {
  execute(input: { readonly series: CandleSeriesDto }): Promise<SizingDto> {
    const { candles } = input.series;
    read.bars = candles.length;
    read.volume = candles.reduce((sum, bar) => sum + bar.v, 0);
    read.first = candles[0]?.t ?? 0;
    read.last = candles.at(-1)?.t ?? 0;
    return Promise.resolve({ symbol: input.series.symbol, bars: read.bars, volume: read.volume });
  }
}

@WorkflowFinish({ name: "candle-workflow-finish", description: "The sizing", output: SizingDto })
export class CandleFinish {}

@Workflow({
  name: "candle-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  providers: [PositionSizing],
  flow: [
    onStart(CandleStart)
      .toAction(PositionSizing)
      .toFinish(CandleFinish),
  ],
})
export class CandleWorkflow {}

@Application({
  name: "candle-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [CandleWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
export class CandleApplication {}
