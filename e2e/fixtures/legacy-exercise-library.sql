CREATE TABLE exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  tags TEXT DEFAULT '[]',
  modality TEXT,
  default_demo_url TEXT,
  is_active INTEGER DEFAULT 1,
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE client_exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_email TEXT NOT NULL,
  exercise_id INTEGER NOT NULL,
  assigned_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id),
  UNIQUE(client_email, exercise_id)
);

CREATE TABLE client_plans (
  email TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch())
);

INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active)
VALUES
  (101, 'Cable Row', '[" Back ", "", "Horizontal Pull"]', ' Cable ', ' https://media.example/cable-row.gif ', 1),
  (102, 'Bodyweight Hold', '["  "]', '   ', NULL, 1),
  (103, 'Retired Drill', '[" Mobility ", "back"]', 'bodyweight', 'https://media.example/retired-drill.mp4', 0),
  (104, 'Uppercase Modality', '[]', 'Bodyweight', NULL, 1);

INSERT INTO client_exercises (client_email, exercise_id)
VALUES ('client@example.com', 101);

INSERT INTO client_plans (email, data)
VALUES ('history@example.com', '{"trainingPlan":[{"date":"2026-07-01","title":"Legacy","nodes":[{"kind":"group","rounds":1,"title":"Main","children":[{"kind":"group","rounds":3,"children":[{"kind":"prescription","name":"Cable Row","perRound":[{"reps":"10","load":"","rpe":""}],"uniform":true,"notes":"","demo":{"images":["https://media.example/historical-cable-row.gif"]}}]}]}]}]}');
