import type { DataMap } from "./data-map.js";
import {
  ClearField,
  collection,
  Delete,
  Keep,
  None,
  Payload,
  Root,
  Tenant,
} from "./data-map-builders.js";

/**
 * The schedules and the ledger of their fires (`ScheduleRepository`, #1615). A schedule is a tenant's, so only a tenant's
 * erasure reaches its row: the operator's words go and the store marks the row erased. A fire goes with the tree it started.
 * The mark of an erased tenant stays: it is what keeps a deployment from giving the tenant schedules again.
 */
export const SCHEDULE_DATA_MAP: DataMap = {
  collections: {
    agboss_schedules: collection(
      ClearField,
      { [Tenant]: "tenant_id" },
      {
        [Payload]: "pause_reason",
        [None]:
          "application_name, schedule_name, tenant_id, workflow, start_name, cadence_spec, cadence_since, time_zone, calendar_spec, overlap_policy, is_enabled, is_paused, next_fire_at, next_slot_at, search_slot_at, search_until, passed_slot_at, passed_until, passed_cadence, passed_since, last_slot_at, dropped_slot_at, last_fired_at, active_execution_id, buffered_slot_at, reserved_slot_at, reserved_execution_id, reserved_tenant_id, reserved_is_held, reserved_is_given_up, reserved_skipped, reserved_uncounted, build_id, build_sequence, takeover_build_id, takeover_build_sequence, takeover_at, resumed_at, resumed_catches_up, claim_instance_id, claim_token, claim_until, erased_at",
      },
    ),
    agboss_schedule_fires: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "execution_id" },
      {
        [None]: "application_name, schedule_name, slot_at, tenant_id, execution_id, fired_at",
      },
    ),
    agboss_schedule_erased_tenants: collection(
      Keep,
      { [Tenant]: "tenant_id" },
      { [None]: "tenant_id, erased_at" },
    ),
  },
};
