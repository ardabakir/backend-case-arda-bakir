/** A saved, successful generation as the API returns it. */
export interface Generation {
  id: string;
  prompt: string;
  result: string;
  cached: boolean;
  createdAt: Date;
}
