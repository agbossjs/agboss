import type { PauseAssignment } from "@agboss/core";

/** Whom a pause is for, as a listing or a result shows it: the persons, the groups and their organisation, each when named. */
export const assignmentShown = ({
  assignees,
  assigneeGroups,
  assigneeOrgId,
}: PauseAssignment): PauseAssignment => ({
  ...(assignees === undefined ? {} : { assignees }),
  ...(assigneeGroups === undefined ? {} : { assigneeGroups }),
  ...(assigneeOrgId === undefined ? {} : { assigneeOrgId }),
});
