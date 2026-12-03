// A Rivet node or caller of the tests runs in Alchemy's runtime phase: Durable Objects bind, and nothing deploys.
// Import this module before any module that declares a Durable Object.
(globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = true;
