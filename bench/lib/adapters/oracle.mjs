/** Answers with the expected JSON. A well-formed dataset must score 100% with it. */
export function createAdapter() {
  return {
    name: 'oracle',
    paid: false,
    needsKey: false,
    async complete({ task }) {
      return { text: JSON.stringify(task.expected), usage: null, costUsd: null, provider: 'oracle', finishReason: 'stop' };
    },
  };
}
