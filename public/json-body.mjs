// The body of an answer to an API request. An answer that is not a success
// rejects, so that the error object in it is never taken for the data asked for.
export async function jsonBody(response) {
  if (response.ok) return response.json();
  const { error } = await response.json().catch(() => ({}));
  throw new Error(error ?? `HTTP ${response.status}`);
}
