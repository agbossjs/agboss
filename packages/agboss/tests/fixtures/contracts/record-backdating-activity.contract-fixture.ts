/** #1609: a record store that keeps the time of a thread's last write, not of its newest: a clock that is behind moves it back. */
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { executionRecordContract } from "../../../src/testing/contracts/index.js";
import type { NewTurn, Turn } from "../../../src/turns/index.js";
import { sqliteTarget, type InstanceSeam } from "../../infrastructure/contracts/store-kinds.js";

class BackdatingRecordRepository extends SqliteExecutionRecordRepository {
  readonly #connection: ReturnType<InstanceSeam["connection"]>;

  constructor(private readonly seam: InstanceSeam) {
    const connection = seam.connection();
    super(connection, seam.clock, seam.application, randomIdGenerator);
    this.#connection = connection;
  }

  override async append(...args: [NewTurn]): Promise<Turn> {
    const turn = await super.append(...args);
    this.#connection.database
      .prepare("UPDATE threads SET last_active_at = ? WHERE id = ?")
      .run(this.seam.clock.now().toISOString(), turn.threadId);
    return turn;
  }
}

executionRecordContract({
  ...sqliteTarget((seam) => new BackdatingRecordRepository(seam)),
  name: "a record store that moves a thread's activity back",
});
