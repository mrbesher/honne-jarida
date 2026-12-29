CREATE TABLE pending_choices (
  update_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES pending_prompts(chat_id, message_id) ON DELETE CASCADE
);
