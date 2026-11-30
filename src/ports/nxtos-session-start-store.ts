export interface NxtosSessionStartStore {
  record(tenantId: string, sessionId: string): Promise<void>;
}
