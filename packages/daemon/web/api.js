// Keep server errors useful, including a new page talking to an older background service.
export async function readApiResponse(response, fallback = "The request failed") {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 404) {
      const error = new Error("Tether’s background service is out of date. Restart Tether, then reload this tab.");
      error.code = "outdated_daemon";
      throw error;
    }
    throw new Error(data.message || (data.error && data.error !== "internal" ? data.error : `${fallback} (HTTP ${response.status}).`));
  }
  return data;
}
