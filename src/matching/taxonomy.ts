/**
 * Skill normalization and role-family affinity — the deterministic half of matching.
 *
 * This exists because the measured weakness of embedding similarity is exactly the
 * distinction this project most needs. Against the dev resume, a frontend posting scored
 * 0.444 and an ML posting 0.427 (2026-12-28, EmbeddingGemma with search prompts): the
 * encoder reports "both are software-engineering prose" and cannot tell a React job from
 * a PyTorch job in a way worth ranking on. Skill overlap can, because "React" and
 * "PyTorch" are different strings and always will be.
 *
 * So the embedding is a prior, and *this* is the discriminator. Both feed `score.ts`.
 *
 * The alias table is hand-maintained and meant to stay that way. A model-generated
 * synonym list would be larger and wrong in ways nobody notices — conflating "Spark" the
 * data engine with "Spark" the Java framework costs a mis-ranked posting every time, and
 * no test would catch it.
 */

/**
 * Canonical skill → every spelling seen in real postings. Lowercase throughout; the
 * canonical key is itself a valid spelling and does not need repeating in its own list.
 */
const SKILL_ALIASES: Record<string, string[]> = {
  // Languages
  python: ['py', 'python3'],
  typescript: ['ts'],
  javascript: ['js', 'ecmascript', 'node javascript'],
  java: [],
  'c++': ['cpp', 'c plus plus', 'c++11', 'c++14', 'c++17'],
  go: ['golang'],
  rust: [],
  sql: [],
  scala: [],
  kotlin: [],
  erlang: [],

  // Backend frameworks / runtimes
  'node.js': ['node', 'nodejs'],
  'express.js': ['express', 'expressjs'],
  'nest.js': ['nest', 'nestjs'],
  django: [],
  flask: [],
  fastapi: ['fast api'],
  spring: ['spring boot', 'springboot'],
  graphql: [],
  grpc: ['g-rpc'],
  'rest api': ['rest', 'restful', 'restful api', 'rest apis'],

  // Data stores
  postgresql: ['postgres', 'psql', 'postgre sql'],
  mysql: [],
  oracle: ['oracle db'],
  mongodb: ['mongo'],
  cassandra: ['apache cassandra'],
  redis: [],
  elasticsearch: ['elastic search', 'opensearch', 'elk'],
  dynamodb: ['dynamo'],
  sqlite: [],
  snowflake: [],
  clickhouse: [],

  // Messaging / streaming
  kafka: ['apache kafka', 'confluent kafka'],
  rabbitmq: ['rabbit mq', 'amqp'],
  pulsar: ['apache pulsar'],
  'event-driven': ['event driven', 'event streaming', 'pub/sub', 'pubsub', 'message queue', 'event-driven architecture'],

  // Infra / platform
  docker: ['containerization', 'containers'],
  kubernetes: ['k8s', 'eks', 'gke', 'aks'],
  terraform: ['iac', 'infrastructure as code'],
  aws: ['amazon web services', 'ec2', 's3', 'lambda'],
  azure: ['microsoft azure'],
  gcp: ['google cloud', 'google cloud platform'],
  jenkins: [],
  'ci/cd': ['cicd', 'continuous integration', 'continuous delivery', 'continuous deployment'],
  datadog: [],
  prometheus: ['grafana'],

  // Systems concepts
  'distributed systems': ['distributed computing', 'distributed architecture'],
  microservices: ['micro services', 'microservice architecture', 'service oriented architecture', 'soa'],
  caching: ['cache', 'caching layer', 'in-memory cache'],
  'system design': ['systems design', 'architecture design', 'software architecture'],
  scalability: ['high availability', 'high throughput', 'low latency', 'performance optimization'],
  concurrency: ['multithreading', 'parallelism', 'async', 'asynchronous programming'],
  'data pipelines': ['etl', 'elt', 'data pipeline', 'ingestion pipeline', 'batch processing'],
  airflow: ['apache airflow', 'dagster', 'prefect'],
  spark: ['apache spark', 'pyspark'],

  // Frontend (present so a frontend posting is *recognized*, not to claim it)
  react: ['react.js', 'reactjs'],
  angular: ['angular.js', 'angularjs'],
  vue: ['vue.js', 'vuejs'],
  'next.js': ['nextjs'],
  css: ['scss', 'sass', 'tailwind'],

  // ML / AI
  pytorch: ['torch'],
  tensorflow: ['tf', 'keras'],
  'scikit-learn': ['sklearn', 'scikit learn'],
  numpy: [],
  pandas: [],
  nlp: ['natural language processing', 'text classification', 'computational linguistics'],
  ner: ['named entity recognition', 'entity extraction'],
  embeddings: ['embedding', 'vector embeddings', 'sentence embeddings', 'semantic search'],
  'vector database': ['vector db', 'pinecone', 'weaviate', 'qdrant', 'milvus', 'faiss', 'chroma'],
  llm: ['large language model', 'large language models', 'foundation model', 'foundation models', 'gpt', 'genai', 'generative ai'],
  rag: ['retrieval augmented generation', 'retrieval-augmented generation'],
  'prompt engineering': ['prompting', 'prompt design'],
  'agents': ['agentic', 'tool calling', 'function calling', 'ai agents', 'llm agents'],
  langchain: ['langgraph', 'llamaindex', 'llama index'],
  'fine-tuning': ['finetuning', 'fine tuning', 'lora', 'peft', 'sft'],
  'model serving': ['model deployment', 'inference serving', 'triton', 'vllm', 'tensorrt'],
  mlops: ['ml ops', 'ml infrastructure', 'ml platform', 'mlflow', 'kubeflow', 'feature store'],
  'reinforcement learning': ['rl', 'ppo', 'rlhf', 'policy gradient'],
  'deep learning': ['neural networks', 'neural network'],
  'computer vision': ['cv', 'image classification', 'object detection'],
  // Kept apart on purpose. Folding LSTM/RNN into "transformers" was wrong in the first
  // draft: a resume whose only sequence work is an LSTM was canonicalised to `transformers`
  // and would have been matched against attention-architecture postings.
  transformers: ['transformer', 'attention mechanism', 'bert', 'self-attention'],
  'sequence models': ['lstm', 'rnn', 'gru', 'bilstm', 'bidirectional lstm', 'sequence model'],
  'experimentation': ['a/b testing', 'ab testing', 'offline evaluation', 'model evaluation', 'evals'],

  // Practice
  playwright: ['selenium', 'puppeteer', 'browser automation'],
  git: ['github', 'gitlab', 'version control'],
  agile: ['scrum', 'kanban'],
  'technical leadership': ['tech lead', 'team lead', 'mentoring', 'led a team'],
};

/** Reverse index, built once: every spelling → its canonical form. */
const ALIAS_TO_CANONICAL = new Map<string, string>();
for (const [canonical, aliases] of Object.entries(SKILL_ALIASES)) {
  ALIAS_TO_CANONICAL.set(canonical, canonical);
  for (const alias of aliases) ALIAS_TO_CANONICAL.set(alias, canonical);
}

/**
 * Maps a raw skill string to its canonical form, or null when the taxonomy has never
 * heard of it.
 *
 * Returning null rather than the raw string is deliberate. An unknown string can still
 * be *reported*, but it must not silently become a scoring token: "excellent
 * communication skills" and "5+ years" both arrive here from real postings, and counting
 * them as matchable skills would inflate every score by the same amount and rank nothing.
 */
export function normalizeSkill(raw: string): string | null {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^(experience (with|in)|proficiency (with|in)|knowledge of|strong|solid|expert(ise)? (with|in)) /, '')
    .replace(/[.,;:]+$/, '');
  if (cleaned.length < 2) return null;

  const direct = ALIAS_TO_CANONICAL.get(cleaned);
  if (direct) return direct;

  // A posting writes "Kafka Streams" or "AWS (EC2, S3)"; the taxonomy holds "kafka" and
  // "aws". Match on a contained alias, longest first so "vector database" wins over the
  // "database" that is not itself a key.
  const candidates = [...ALIAS_TO_CANONICAL.keys()]
    .filter((alias) => alias.length >= 3 && new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(cleaned))
    .sort((a, b) => b.length - a.length);
  const best = candidates[0];
  return best ? (ALIAS_TO_CANONICAL.get(best) ?? null) : null;
}

/** Normalizes a list, drops unknowns and duplicates, preserves first-seen order. */
export function normalizeSkills(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const skill of raw) {
    const canonical = normalizeSkill(skill);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

/**
 * How well a posting's role family suits a track: 1 is the target, 0 is the wrong job.
 *
 * The middle values are the interesting ones. `data_engineering` is 0.75 for the dev track
 * because pipeline and ingestion work is backend work under another name. `ml_engineering`
 * scores 0.55 there rather than 0 so those postings appear low rather than vanish.
 *
 * `devops_sre` is 0.5 for dev and not higher: it shares tooling with backend work but not
 * on-call or infrastructure ownership, and a near-match score would flood the list.
 *
 * These are hand-set for one person's background. Retune them for yours.
 */
const TRACK_FAMILY_AFFINITY: Record<string, Partial<Record<string, number>>> = {
  dev: {
    backend: 1.0,
    distributed_systems: 1.0,
    fullstack: 0.85,
    data_engineering: 0.75,
    devops_sre: 0.5,
    // Measured 2026-12-28: without families of their own, support and security postings
    // were labelled `backend` and inherited a 1.0 affinity, which put a Technical Services
    // Engineer at 86 on the dev board. They are adjacent work, not the target work.
    security: 0.45,
    support_escalation: 0.2,
    ml_engineering: 0.55,
    ai_llm: 0.5,
    data_science: 0.25,
    frontend: 0.2,
    mobile: 0.1,
    qa: 0.1,
    other: 0.3,
  },
  ai_ml: {
    ai_llm: 1.0,
    ml_engineering: 1.0,
    data_science: 0.8,
    // An ML-platform job is often titled plain "backend" — and backend
    // strength carries over to ML *infrastructure*, so it stays high.
    data_engineering: 0.7,
    backend: 0.6,
    distributed_systems: 0.6,
    fullstack: 0.4,
    devops_sre: 0.35,
    security: 0.15,
    support_escalation: 0.2,
    frontend: 0.1,
    mobile: 0.05,
    qa: 0.05,
    other: 0.3,
  },
};

export function roleFamilyAffinity(track: string, family: string): number {
  return TRACK_FAMILY_AFFINITY[track]?.[family] ?? 0.3;
}
