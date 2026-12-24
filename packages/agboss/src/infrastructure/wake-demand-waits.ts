import { seconds, type Milliseconds } from "../units/index.js";

/** How long after its claim a root whose claimer never began it is queued again (#1614): what the stuck look waits, and #786 counts. */
export const START_WAIT: Milliseconds = seconds(30);

/** How long after it was asked for a reassignment's unsent replacement is sent again (#946): what the resend look waits, and #786 counts. */
export const RESEND_WAIT: Milliseconds = seconds(30);
