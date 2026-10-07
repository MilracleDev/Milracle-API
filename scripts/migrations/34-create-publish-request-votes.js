// 上架审核双人投票制：为 PublishRequests 新增投票表（参考 ChartVotes）。
// 一个版主对一个上架申请只能投一票，approves>=2 通过、rejects>=1 打回。
export const name = '34-create-publish-request-votes'

export async function up(sql) {
  await sql`CREATE TABLE IF NOT EXISTS PublishRequestVotes (
    request_id INTEGER REFERENCES PublishRequests(id) ON DELETE CASCADE,
    voter_id INTEGER REFERENCES Users(id),
    vote VARCHAR(10) NOT NULL, -- 'approve' or 'reject'
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (request_id, voter_id)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_publish_request_votes_request ON PublishRequestVotes (request_id)`;
}

export const down = async (sql) => {
  await sql`DROP INDEX IF EXISTS idx_publish_request_votes_request`;
  await sql`DROP TABLE IF EXISTS PublishRequestVotes`;
};
