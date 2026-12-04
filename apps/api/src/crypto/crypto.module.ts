import { type DynamicModule, Module } from '@nestjs/common';
import { SECRET_KEY } from '../infra/tokens.js';
import { SecretBox } from './secret-box.js';

/**
 * Holds SECRET_KEY, known by the worker only (fiche 04, #70), and the
 * encryption of the secrets of the GitHub App with it (SecretBox,
 * AES-256-GCM, fiche 11). Loaded only in the worker process; global there,
 * so that the GitHub client reaches the SecretBox without the api ever
 * being able to.
 */
@Module({})
export class CryptoModule {
  static register(secretKey: string): DynamicModule {
    return {
      module: CryptoModule,
      global: true,
      providers: [
        { provide: SECRET_KEY, useValue: secretKey },
        { provide: SecretBox, useFactory: () => new SecretBox(secretKey) },
      ],
      exports: [SECRET_KEY, SecretBox],
    };
  }
}
