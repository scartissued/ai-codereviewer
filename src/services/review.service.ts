import { generateText } from 'ai';
import {
  PullRequestEventType,
  REVIEW_EMPTY_RESPONSE_PREFIX,
  REVIEW_FILES_ROUTE,
  REVIEW_GENERIC_FAILURE_COMMENT,
  REVIEW_LOG_LLM_PREFIX,
  REVIEW_LOG_PARSE_ERROR_PREFIX,
  REVIEW_LOG_SKIP_PREFIX,
  REVIEW_MAX_OUTPUT_TOKENS,
  REVIEW_MODEL,
  REVIEW_PROMPT_TEMPLATE,
  REVIEW_TEMPERATURE,
  REVIEW_TIMEOUT_FAILURE_COMMENT,
  REVIEW_TIMEOUT_MS,
} from '../constants/review.constants.js';
import {
  submitPullRequestReview,
  submitReviewFailureComment,
  updatePRSummary,
} from '../helpers/review/github.js';
import { parseReviewPayload } from '../helpers/review/parser.js';
import {
  OctokitLike,
  PullRequestFile,
  PullRequestPayload,
  ReviewPayload,
} from '../types/review.types.js';

export type { PullRequestPayload } from '../types/review.types.js';

export async function runPullRequestAnalysis(
  octokit: OctokitLike,
  payload: PullRequestPayload,
): Promise<ReviewPayload | null> {
  const { pull_request, repository } = payload;
  const owner = repository.owner.login;
  const repo = repository.name;
  const prNumber = pull_request.number;

  const { data } = await octokit.request(`GET ${REVIEW_FILES_ROUTE}`, {
    owner,
    repo,
    pull_number: prNumber,
  });
  const files = Array.isArray(data) ? (data as PullRequestFile[]) : [];

  const prBody = pull_request.body ?? '';

  const diffText = files
    .filter((f) => f.patch)
    .map((f) => `File: ${f.filename}\n${f.patch}`)
    .join('\n\n');

  if (!diffText.trim()) {
    return null;
  }

  const prompt = `${REVIEW_PROMPT_TEMPLATE}${diffText}`;

  const result = await generateText({
    model: REVIEW_MODEL,
    prompt,
    temperature: REVIEW_TEMPERATURE,
    maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
    abortSignal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
  });

  const trimmedText = result.text.trim();

  if (!trimmedText) {
    throw new Error(`${REVIEW_EMPTY_RESPONSE_PREFIX}${prNumber}`);
  }

  let reviewPayload: ReviewPayload;
  try {
    reviewPayload = parseReviewPayload(trimmedText);
  } catch {
    throw new Error(`${REVIEW_LOG_PARSE_ERROR_PREFIX} pr=${prNumber}`);
  }

  await updatePRSummary({
    octokit,
    owner,
    repo,
    prNumber,
    body: prBody,
    summary: reviewPayload.summary,
  });

  await submitPullRequestReview({
    octokit,
    owner,
    repo,
    prNumber,
    reviewPayload,
  });

  return reviewPayload;
}

const isTimeoutError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);

  return (
    message.includes('aborted due to timeout') ||
    message.includes('TimeoutError') ||
    message.includes('timed out')
  );
};

export async function handlePullRequestEvent(input: {
  octokit: OctokitLike;
  payload: PullRequestPayload;
  event: PullRequestEventType;
}): Promise<ReviewPayload | null> {
  const { octokit, payload } = input;
  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const prNumber = payload.pull_request.number;

  try {
    return await runPullRequestAnalysis(octokit, payload);
  } catch (error) {
    await submitReviewFailureComment({
      octokit,
      owner,
      repo,
      prNumber,
      body: isTimeoutError(error)
        ? REVIEW_TIMEOUT_FAILURE_COMMENT
        : REVIEW_GENERIC_FAILURE_COMMENT,
    });

    return null;
  }
}
