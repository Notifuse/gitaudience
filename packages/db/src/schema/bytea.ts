import { customType } from 'drizzle-orm/pg-core';

/** `bytea` (drizzle-orm has no column of this type): read and written as a Buffer by node-postgres. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
