insert into public.roles (id, label, description) values
  ('actor', 'Actor', 'Screen and stage performers'),
  ('script-reader', 'Script reader / story analyst', 'Coverage, script notes, and story analysis'),
  ('voice-over-reader', 'Voice-over reader / narrator', 'Narration, voice-over, and spoken-word performance'),
  ('filmmaker', 'Filmmaker', 'Directors and independent filmmakers'),
  ('writer', 'Writer', 'Screenwriters and story developers'),
  ('director', 'Director', 'Film and commercial directors'),
  ('editor', 'Editor', 'Film and video editors'),
  ('cinematographer', 'Cinematographer', 'Directors of photography'),
  ('composer', 'Composer', 'Film and background-score composers')
on conflict (id) do nothing;

insert into public.skills (id, role_id, label) values
  ('actor-screen', 'actor', 'Screen acting'),
  ('actor-theatre', 'actor', 'Theatre performance'),
  ('actor-voice', 'actor', 'Voice performance'),
  ('reader-coverage', 'script-reader', 'Script coverage'),
  ('reader-notes', 'script-reader', 'Script notes'),
  ('reader-analysis', 'script-reader', 'Story analysis'),
  ('narrator-documentary', 'voice-over-reader', 'Documentary narration'),
  ('narrator-commercial', 'voice-over-reader', 'Commercial voice-over'),
  ('narrator-audiobook', 'voice-over-reader', 'Audiobook narration'),
  ('filmmaker-short', 'filmmaker', 'Short-film direction'),
  ('filmmaker-doc', 'filmmaker', 'Documentary direction'),
  ('writer-screenplay', 'writer', 'Screenwriting'),
  ('writer-treatment', 'writer', 'Treatments and outlines'),
  ('director-commercial', 'director', 'Commercial direction'),
  ('director-music-video', 'director', 'Music-video direction'),
  ('editor-narrative', 'editor', 'Narrative editing'),
  ('editor-social', 'editor', 'Social video editing'),
  ('dop-cinematography', 'cinematographer', 'Cinematography'),
  ('composer-score', 'composer', 'Original scoring')
on conflict (id) do nothing;
