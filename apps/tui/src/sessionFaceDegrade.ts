/** Explicit-degrade constructor for session-face members an implementation
 * cannot express (remote: the wire lacks the operation; mock: the dev fixture
 * does not implement it). Centralises the failure literal so unsupported-call
 * errors read identically across implementations and the shape exists once. */
export function unsupported(face: string, method: string, where: string): (...args: never[]) => never {
  return () => {
    throw new Error(`${method} is not supported on ${where} (${face} face)`);
  };
}
