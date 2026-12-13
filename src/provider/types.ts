/** When `signal` aborts, the call should stop and reject. */
export interface AiProvider {
  generate(prompt: string, signal?: AbortSignal): Promise<string>;
}
