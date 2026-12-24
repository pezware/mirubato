-- Initial schema of the shared database
--
-- The staging and production databases were first built by the old backend
-- service, which has since been removed, and only then by this folder. Later
-- migrations rely on tables and columns that only the backend created, such as
-- users.primary_instrument, so this file creates the schema the backend left.
--
-- Existing databases already have this migration recorded and never run it
-- again. If one did, every statement here skips what already exists.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  display_name TEXT,
  primary_instrument TEXT NOT NULL DEFAULT 'PIANO' CHECK (primary_instrument IN ('PIANO', 'GUITAR')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  auth_provider TEXT DEFAULT 'magic_link' CHECK (auth_provider IN ('magic_link', 'google')),
  google_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE TRIGGER IF NOT EXISTS update_users_updated_at
AFTER UPDATE ON users
BEGIN
  UPDATE users SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT PRIMARY KEY,
  preferences TEXT NOT NULL, -- JSON data
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sheet_music (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  composer TEXT NOT NULL,
  opus TEXT,
  movement TEXT,
  instrument TEXT NOT NULL CHECK (instrument IN ('PIANO', 'GUITAR')),
  difficulty TEXT NOT NULL CHECK (difficulty IN ('BEGINNER', 'INTERMEDIATE', 'ADVANCED')),
  difficulty_level INTEGER NOT NULL CHECK (difficulty_level >= 1 AND difficulty_level <= 10),
  grade_level TEXT,
  duration_seconds INTEGER NOT NULL,
  time_signature TEXT NOT NULL,
  key_signature TEXT NOT NULL,
  tempo_marking TEXT,
  suggested_tempo INTEGER NOT NULL,
  style_period TEXT NOT NULL CHECK (style_period IN ('BAROQUE', 'CLASSICAL', 'ROMANTIC', 'MODERN', 'CONTEMPORARY')),
  tags TEXT NOT NULL, -- JSON array
  measures_data TEXT NOT NULL, -- JSON data
  metadata TEXT, -- JSON data
  thumbnail TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sheet_music_instrument ON sheet_music(instrument);
CREATE INDEX IF NOT EXISTS idx_sheet_music_difficulty ON sheet_music(difficulty);
CREATE INDEX IF NOT EXISTS idx_sheet_music_instrument_difficulty ON sheet_music(instrument, difficulty);
CREATE INDEX IF NOT EXISTS idx_sheet_music_style_period ON sheet_music(style_period);

CREATE TABLE IF NOT EXISTS practice_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  instrument TEXT NOT NULL CHECK (instrument IN ('PIANO', 'GUITAR')),
  sheet_music_id TEXT,
  session_type TEXT NOT NULL CHECK (session_type IN ('FREE_PRACTICE', 'GUIDED_PRACTICE', 'ASSESSMENT')),
  started_at DATETIME NOT NULL,
  completed_at DATETIME,
  paused_duration INTEGER DEFAULT 0, -- Total paused time in seconds
  accuracy_percentage REAL,
  notes_attempted INTEGER DEFAULT 0,
  notes_correct INTEGER DEFAULT 0,
  sync_version INTEGER DEFAULT 1,
  checksum TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME,
  device_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (sheet_music_id) REFERENCES sheet_music(id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON practice_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user_instrument ON practice_sessions(user_id, instrument);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON practice_sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user_started ON practice_sessions(user_id, started_at);

CREATE TABLE IF NOT EXISTS practice_logs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  activity_type TEXT NOT NULL CHECK (activity_type IN ('SIGHT_READING', 'SCALES', 'REPERTOIRE', 'ETUDES', 'TECHNIQUE', 'OTHER')),
  duration_seconds INTEGER NOT NULL,
  tempo_practiced INTEGER,
  target_tempo INTEGER,
  focus_areas TEXT, -- JSON array
  self_rating INTEGER CHECK (self_rating >= 1 AND self_rating <= 10),
  notes TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (session_id) REFERENCES practice_sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_logs_session ON practice_logs(session_id);
CREATE INDEX IF NOT EXISTS idx_logs_created_at ON practice_logs(created_at);

CREATE TABLE IF NOT EXISTS logbook_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL, -- Unix timestamp in milliseconds
  duration INTEGER NOT NULL, -- Duration in seconds
  type TEXT NOT NULL CHECK (type IN ('PRACTICE', 'PERFORMANCE', 'LESSON', 'REHEARSAL')),
  instrument TEXT NOT NULL CHECK (instrument IN ('PIANO', 'GUITAR')),
  pieces TEXT NOT NULL DEFAULT '[]', -- JSON array of PieceReference objects
  techniques TEXT NOT NULL DEFAULT '[]', -- JSON array of strings
  goal_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of goal IDs
  notes TEXT,
  mood TEXT CHECK (mood IN ('FRUSTRATED', 'NEUTRAL', 'SATISFIED', 'EXCITED')),
  tags TEXT NOT NULL DEFAULT '[]', -- JSON array of strings
  session_id TEXT,
  metadata TEXT, -- JSON object with source, accuracy, notesPlayed, mistakeCount
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sync_version INTEGER DEFAULT 1,
  checksum TEXT,
  deleted_at DATETIME,
  device_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES practice_sessions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_user_id ON logbook_entries(user_id);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_timestamp ON logbook_entries(timestamp);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_type ON logbook_entries(type);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_instrument ON logbook_entries(instrument);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_mood ON logbook_entries(mood);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_session_id ON logbook_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_created_at ON logbook_entries(created_at);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  target_date INTEGER, -- Unix timestamp in milliseconds
  progress REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  milestones TEXT NOT NULL DEFAULT '[]', -- JSON array of GoalMilestone objects
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'PAUSED', 'CANCELLED')),
  linked_entries TEXT NOT NULL DEFAULT '[]', -- JSON array of logbook entry IDs
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  sync_version INTEGER DEFAULT 1,
  checksum TEXT,
  deleted_at DATETIME,
  device_id TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_goals_user_id ON goals(user_id);
CREATE INDEX IF NOT EXISTS idx_goals_status ON goals(status);
CREATE INDEX IF NOT EXISTS idx_goals_target_date ON goals(target_date);
CREATE INDEX IF NOT EXISTS idx_goals_created_at ON goals(created_at);

CREATE TABLE IF NOT EXISTS sync_metadata (
  user_id TEXT PRIMARY KEY,
  last_sync_timestamp INTEGER NOT NULL DEFAULT 0,
  sync_token TEXT,
  pending_sync_count INTEGER NOT NULL DEFAULT 0,
  last_sync_status TEXT NOT NULL DEFAULT 'never' CHECK (last_sync_status IN ('never', 'success', 'partial', 'failed')),
  last_sync_error TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS deleted_entities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  deleted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sync_metadata_user_id ON sync_metadata(user_id);
CREATE INDEX IF NOT EXISTS idx_deleted_entities_user_id ON deleted_entities(user_id);
CREATE INDEX IF NOT EXISTS idx_deleted_entities_deleted_at ON deleted_entities(deleted_at);
CREATE INDEX IF NOT EXISTS idx_practice_sessions_updated_at ON practice_sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_goals_updated_at ON goals(updated_at);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_updated_at ON logbook_entries(updated_at);
CREATE INDEX IF NOT EXISTS idx_practice_sessions_device ON practice_sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_logbook_entries_device ON logbook_entries(device_id);
CREATE INDEX IF NOT EXISTS idx_goals_device ON goals(device_id);

CREATE TABLE IF NOT EXISTS device_info (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  user_agent TEXT,
  platform TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_device_info_user ON device_info(user_id);

CREATE TABLE IF NOT EXISTS sync_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT,
  operation TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  status TEXT NOT NULL,
  message TEXT,
  timestamp INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sync_logs_user ON sync_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_sync_logs_timestamp ON sync_logs(timestamp);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sync_data (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  data TEXT NOT NULL, -- JSON blob
  checksum TEXT NOT NULL,
  version INTEGER DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(user_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_sync_data_user ON sync_data(user_id);
CREATE INDEX IF NOT EXISTS idx_sync_data_type ON sync_data(entity_type);
CREATE INDEX IF NOT EXISTS idx_sync_data_updated ON sync_data(updated_at);
CREATE TRIGGER IF NOT EXISTS update_sync_data_updated_at
AFTER UPDATE ON sync_data
BEGIN
  UPDATE sync_data SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
END;
