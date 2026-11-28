export default {
  benchmark: {
    input: './openapi.yaml',
    output: {
      target: './generated/orval/client.ts',
      client: 'fetch',
      mode: 'single',
      headers: true,
      override: {
        mutator: {
          path: './custom_fetch.ts',
          name: 'customFetch',
        },
      },
    },
  },
}
