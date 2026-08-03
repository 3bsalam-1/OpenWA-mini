export default () => ({
  port: parseInt(process.env.PORT || '2785', 10),

  // Main Database configuration (always SQLite)
  database: {
    type: 'sqlite' as const,
    database: './data/main.sqlite',
    // Schema auto-sync is ON by default — the auth DB ships no migrations, so the
    // api_keys table is created via synchronize. Set MAIN_DATABASE_SYNCHRONIZE=false
    // only if you manage this schema yourself.
    synchronize: process.env.MAIN_DATABASE_SYNCHRONIZE !== 'false',
    logging: process.env.DATABASE_LOGGING === 'true',
  },

  // Data Storage Database configuration (SQLite or PostgreSQL)
  dataDatabase: {
    type: process.env.DATABASE_TYPE || 'sqlite',
    database: process.env.DATABASE_NAME || './data/openwa-mini.sqlite',
    host: process.env.DATABASE_HOST || 'localhost',
    port: parseInt(process.env.DATABASE_PORT || '5432', 10),
    username: process.env.DATABASE_USERNAME,
    password: process.env.DATABASE_PASSWORD,
    synchronize: process.env.DATABASE_SYNCHRONIZE === 'true',
    logging: process.env.DATABASE_LOGGING === 'true',
    poolSize: parseInt(process.env.DATABASE_POOL_SIZE || '10', 10),
  },

  // WhatsApp engine configuration
  engine: {
    type: process.env.ENGINE_TYPE || 'whatsapp-web.js',
    puppeteer: {
      headless: process.env.PUPPETEER_HEADLESS !== 'false',
      args: (process.env.PUPPETEER_ARGS || '--no-sandbox,--disable-setuid-sandbox').split(','),
    },
    sessionDataPath: process.env.SESSION_DATA_PATH || './data/sessions',
  },

  // Human-like typing simulation.
  // OFF by default: enabling it adds latency to every send, and this gateway's
  // primary use case is OTP delivery.
  typing: {
    enabled: process.env.TYPING_SIMULATION_ENABLED === 'true',
    wpm: parseInt(process.env.TYPING_WPM || '45', 10),
    minMs: parseInt(process.env.TYPING_MIN_MS || '700', 10),
    // Total budget for one send: pre-delay + every chunk.
    maxMs: parseInt(process.env.TYPING_MAX_MS || '12000', 10),
    preDelayMs: parseInt(process.env.TYPING_PRE_DELAY_MS || '800', 10),
    jitter: parseFloat(process.env.TYPING_JITTER || '0.15'),
    markSeen: process.env.TYPING_MARK_SEEN === 'true',
    chunk: process.env.TYPING_CHUNK_ENABLED === 'true',
    chunkMaxChars: parseInt(process.env.TYPING_CHUNK_MAX_CHARS || '280', 10),
  },

  // API configuration
  api: {
    rateLimit: {
      shortTtl: parseInt(process.env.RATE_LIMIT_SHORT_TTL || '1000', 10),
      shortLimit: parseInt(process.env.RATE_LIMIT_SHORT_LIMIT || '10', 10),
      mediumTtl: parseInt(process.env.RATE_LIMIT_MEDIUM_TTL || '60000', 10),
      mediumLimit: parseInt(process.env.RATE_LIMIT_MEDIUM_LIMIT || '100', 10),
      longTtl: parseInt(process.env.RATE_LIMIT_LONG_TTL || '3600000', 10),
      longLimit: parseInt(process.env.RATE_LIMIT_LONG_LIMIT || '1000', 10),
    },
  },
});
