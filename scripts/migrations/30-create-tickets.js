export const name = '30-create-tickets'

export const up = async (sql) => {
  await sql`CREATE TABLE IF NOT EXISTS Tickets (
    id SERIAL PRIMARY KEY,
    type VARCHAR(30) NOT NULL,
    reason VARCHAR(50),
    status VARCHAR(20) DEFAULT 'open',
    reporter_id INTEGER NOT NULL REFERENCES Users(id) ON DELETE CASCADE,
    target_type VARCHAR(30),
    target_id INTEGER,
    subject VARCHAR(200) NOT NULL,
    content TEXT NOT NULL,
    attachments TEXT,
    handler_id INTEGER REFERENCES Users(id) ON DELETE SET NULL,
    last_staff_action_at TIMESTAMP,
    resolved_by INTEGER REFERENCES Users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    closed_at TIMESTAMP,
    closed_reason TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`;

  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_reporter ON Tickets (reporter_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_status ON Tickets (status)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_target ON Tickets (target_type, target_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_tickets_staff_action ON Tickets (last_staff_action_at)`;

  await sql`CREATE TABLE IF NOT EXISTS TicketMessages (
    id SERIAL PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES Tickets(id) ON DELETE CASCADE,
    author_id INTEGER NOT NULL REFERENCES Users(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    attachments TEXT,
    is_internal BOOLEAN DEFAULT FALSE,
    deleted BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
  )`;

  await sql`CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON TicketMessages (ticket_id)`;

  // 同一举报人对同一目标同时只能存在一条未关闭的举报
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS uidx_tickets_active_report
    ON Tickets (reporter_id, target_type, target_id)
    WHERE target_id IS NOT NULL AND status IN ('open', 'in_progress')`;
}

export const down = async (sql) => {
  await sql`DROP TABLE IF EXISTS TicketMessages`;
  await sql`DROP TABLE IF EXISTS Tickets`;
}
