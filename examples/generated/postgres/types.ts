export interface IssuesRow {
  _datatap_load_id: string | null;
  id: string;
  number: string | null;
  title: string | null;
  state: string | null;
  author: string | null;
  is_pull_request: boolean | null;
  labels: unknown;
  created_at: Date | null;
  updated_at: Date | null;
  closed_at: Date | null;
}
