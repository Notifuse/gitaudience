import { schema } from '@gitaudience/db';
import { defineFactory } from './factory.js';

const fixedCreatedAt = new Date('2026-11-17T12:00:00.000Z');

/** The single row of instance_settings (model §2.1). */
export const instanceSettingsFactory = defineFactory(schema.instanceSettings, () => ({ createdAt: fixedCreatedAt }));
export const makeInstanceSettings = instanceSettingsFactory.make;
