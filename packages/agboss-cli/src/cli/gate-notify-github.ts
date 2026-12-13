import type { GateNotice, NoticeSent, NotifyLines } from "./gate-notify-text.js";
import { labelOf, markerOf, noticeText } from "./gate-notify-text.js";

/**
 * The github channel of a gate's `notify` (#726): one issue per gate and subject, found again by its label and the
 * fingerprint marker in its body — commented on while open, opened once when none is (`dedupeBy: none`: one per failure).
 */

/** A notification that could not be sent. */
export class NotifyError extends Error {
  override name = "NotifyError";
}

export async function sent(response: Response, what: string): Promise<Response> {
  if (!response.ok) throw new NotifyError(`${what} answered HTTP ${String(response.status)}`);
  return response;
}

/** The open issues of a label, page by page (at most 10 pages of 100). */
async function openIssuesOf(
  fetcher: typeof fetch,
  api: string,
  headers: Record<string, string>,
  label: string,
): Promise<readonly { number: number; body?: string | null }[]> {
  // Stryker disable next-line ArrayDeclaration: equivalent: a text among the issues has no body, so no marker is found in it
  const issues: { number: number; body?: string | null }[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `${api}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100&page=${String(page)}`;
    const answer = await sent(await fetcher(url, { headers }), "GitHub's issue search");
    const found = (await answer.json()) as { number: number; body?: string | null }[];
    issues.push(...found);
    if (found.length < 100) break;
  }
  return issues;
}

/** Where the issues are and who asks: the repository's API, its headers, the label of the gate's family. */
interface GitHubPlace {
  readonly fetcher: typeof fetch;
  readonly api: string;
  readonly headers: Record<string, string>;
  readonly label: string;
}

/** A POST to the repository's API; anything but a 2xx is a failure of the notification. */
const post = async (
  place: GitHubPlace,
  path: string,
  body: object,
  what: string,
): Promise<void> => {
  await sent(
    await place.fetcher(`${place.api}${path}`, {
      method: "POST",
      headers: place.headers,
      body: JSON.stringify(body),
    }),
    what,
  );
};

/** One subject: a comment on its open issue, or a new issue. Whether one was opened. */
async function toldOne(
  place: GitHubPlace,
  notice: GateNotice,
  subject: string,
  open: readonly { number: number; body?: string | null }[] | undefined,
): Promise<boolean> {
  const marker = markerOf(notice.trigger, subject);
  const body = `${noticeText(notice, subject)}\n\n${marker}`;
  // Stryker disable next-line StringLiteral: equivalent: no marker is in any other text either (it holds `<!-- agboss-`)
  const known = open?.find((issue) => (issue.body ?? "").includes(marker));
  if (known !== undefined) {
    await post(
      place,
      `/issues/${String(known.number)}/comments`,
      { body },
      "GitHub's issue comment",
    );
    return false;
  }
  const title = `agboss ${notice.trigger} gate failed: ${subject}`;
  await post(place, "/issues", { title, body, labels: [place.label] }, "GitHub's issue create");
  return true;
}

export async function toGitHub(
  notice: GateNotice,
  lines: NotifyLines,
  env: NodeJS.ProcessEnv,
  fetcher: typeof fetch,
): Promise<NoticeSent> {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository } = env;
  if (token === undefined || repository === undefined)
    throw new NotifyError(
      "the github channel needs GITHUB_TOKEN and GITHUB_REPOSITORY in the process's environment",
    );
  const place: GitHubPlace = {
    fetcher,
    api: `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${repository}`,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    label: labelOf(notice.trigger),
  };
  const isDeduped = (lines.dedupeBy ?? "gate-and-suite") === "gate-and-suite";
  const open = isDeduped
    ? await openIssuesOf(fetcher, place.api, place.headers, place.label)
    : undefined;
  const opened: string[] = [];
  const commented: string[] = [];
  for (const subject of notice.subjects)
    ((await toldOne(place, notice, subject, open)) ? opened : commented).push(subject);
  return { channel: "github", opened, commented, messages: 0 };
}
