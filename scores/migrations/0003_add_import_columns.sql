-- Safe migration to add columns for the import feature
-- This migration handles both local and production environments
-- Note: ALTER TABLE ADD COLUMN will fail if column exists, but that's OK
-- The migration system will continue with the rest of the statements

-- Add created_by column (may already exist)
ALTER TABLE scores ADD COLUMN created_by TEXT;

-- Rendering status, which 0004 onwards expect
ALTER TABLE scores ADD COLUMN processing_status TEXT DEFAULT 'pending';
ALTER TABLE scores ADD COLUMN processing_error TEXT;

-- The import columns and their indexes come in 0006

-- Create indexes (safe to run multiple times)
CREATE UNIQUE INDEX IF NOT EXISTS idx_scores_slug ON scores(slug);
CREATE INDEX IF NOT EXISTS idx_scores_processing_status ON scores(processing_status);

-- Update existing records to have slugs based on ID (safe for production)
UPDATE scores 
SET slug = id 
WHERE slug IS NULL;

-- Update processing status for existing records with PDFs
UPDATE scores 
SET processing_status = 'completed' 
WHERE processing_status IS NULL 
AND pdf_url IS NOT NULL;

-- Ensure score_analytics entries exist for all scores
INSERT OR IGNORE INTO score_analytics (score_id, view_count, download_count, render_count)
SELECT id, 0, 0, 0 FROM scores
WHERE id NOT IN (SELECT score_id FROM score_analytics);