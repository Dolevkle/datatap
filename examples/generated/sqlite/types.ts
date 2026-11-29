export interface IssuesRow {
  _datatap_load_id: string | null;
  id: number;
  number: number | null;
  title: string | null;
  state: string | null;
  author: string | null;
  is_pull_request: number | null;
  labels: string | null;
  created_at: string | null;
  updated_at: string | null;
  closed_at: string | null;
}
