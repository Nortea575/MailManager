import type { MailServer, OAuthProviderId, ProviderId } from './mail';

export interface DotMailbox {
  id: string;
  provider: ProviderId;
  name: string;
  email: string;
}

export interface DotImapGrant extends DotMailbox {
  kind: 'imap';
  provider: Exclude<ProviderId, OAuthProviderId>;
  server: MailServer;
  username: string;
  password: string;
}

export interface DotOAuthMailbox extends DotMailbox {
  provider: OAuthProviderId;
}

export interface DotOAuthGrant extends DotOAuthMailbox {
  kind: 'oauth';
  refreshToken: string;
}

export type DotGrant = DotImapGrant | DotOAuthGrant;

export interface DotServiceState {
  shared: DotMailbox[];
  pending: string[];
  oauth: Record<OAuthProviderId, boolean>;
}

export interface DotSettingsState {
  origin: string | null;
  service?: DotServiceState;
  issue?: string;
}

export interface DotRemoteTarget {
  host: string;
  port: number;
  username: string;
  fingerprint: string;
  keyFile: string | null;
}

export type DotRemoteAction = 'status' | 'install' | 'start' | 'stop' | 'restart';

export interface DotRemoteStatus {
  version: string | null;
  service: 'missing' | 'active' | 'inactive' | 'failed';
  configured: boolean;
}

export interface DotRemoteState {
  target: DotRemoteTarget | null;
  packageVersion: string | null;
  status?: DotRemoteStatus;
}
