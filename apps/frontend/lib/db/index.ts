import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";

import * as schema from "./schema";

const databaseUrl =
  process.env.DATABASE_URL ??
  "postgresql://bookify:bookify@127.0.0.1:5432/bookify";

const pool = new Pool({ connectionString: databaseUrl });

export const db = drizzle({ client: pool, schema });
export { schema };
