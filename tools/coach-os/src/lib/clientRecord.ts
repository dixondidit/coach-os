/** One row of the local `clients` mirror, as the Today board and the Edit Client dialog use it. */
export type ClientStatus = 'active' | 'paused' | 'archived';

export type Client = {
  email: string;
  name: string;
  phone: string | null;
  joinedOn: string | null;
  status: ClientStatus;
  displayOrder: number;
  summary: string | null;
  createdAt: number | null;
  updatedAt: number | null;
};

/** Anything other than paused or archived reads as active, as the API stores it. */
export function normalizeClientStatus(status: string): ClientStatus {
  return status === 'paused' || status === 'archived' ? status : 'active';
}
