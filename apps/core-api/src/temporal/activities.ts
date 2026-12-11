export function createActivities() {
  return {
    async echo(text: string): Promise<string> {
      return `pong:${text}`;
    },
  };
}
