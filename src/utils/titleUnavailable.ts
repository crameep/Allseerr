/**
 * Whether a title failed to load because the service it is read from could
 * not answer (502, 503), rather than because the title does not exist. Such
 * a title is shown as unavailable, not as not found.
 */
export const isTitleUnavailable = (error: unknown): boolean => {
  const status = (error as { response?: { status?: number } } | undefined)
    ?.response?.status;

  return status === 502 || status === 503;
};
