use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    Youtube, Soundcloud, Audius, Jiosaavn, Deezer, Radio, Jamendo,
    Archive, Spotify, StatsFm, ListenBrainz, Local, Plugin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String, pub title: String, pub artist: String, pub album: String,
    pub duration_ms: u64, pub artwork_url: String, pub provider: ProviderKind,
    pub source_id: String, pub external_url: String,
    pub played_at: Option<String>, pub platform: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackStream {
    pub proxy_url: String, pub mime_type: String, pub bitrate: u32, pub is_hls: bool,
    #[serde(default)] pub is_embed: bool,
    pub quality_label: String, pub resolved_provider: ProviderKind, pub title: String, pub artist: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedStream {
    pub url: String, pub mime_type: String, pub bitrate: u32, pub is_hls: bool,
    pub quality_label: String, pub user_agent: String,
    pub referer: Option<String>, pub auth_header: Option<String>,
    pub provider: ProviderKind, pub cached_at_epoch: u64,
    pub warmed_head: Option<crate::stream_proxy::WarmedHead>,
}
impl ResolvedStream {
    pub fn youtube_embed_id(&self) -> Option<&str> { self.url.strip_prefix("yt-embed:") }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedPlaylist { pub name: String, pub source: String, pub artwork_url: String, pub tracks: Vec<Track> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundCloudLibrary {
    pub username: String, pub permalink: String, pub avatar_url: String, pub followers: u64,
    pub likes: Vec<Track>, pub tracks: Vec<Track>, pub playlists: Vec<ImportedPlaylist>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudiusLibrary {
    pub handle: String, pub name: String, pub avatar_url: String, pub followers: u64,
    pub favorites: Vec<Track>, pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedShelf { pub title: String, pub tracks: Vec<Track> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeHomeFeed { pub shelves: Vec<FeedShelf> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsData { pub synced_lyrics: Option<String>, pub plain_lyrics: Option<String>, pub instrumental: bool, pub source: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChordBarre { pub fret: u8, pub from_string: u8, pub to_string: u8, pub finger: u8 }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChordVoicing { pub frets: Vec<i8>, pub fingers: Vec<u8>, pub base_fret: u8, pub barres: Vec<ChordBarre> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChordChartVersion {
    pub id: String, pub artist: String, pub title: String, pub rating: f64, pub votes: u64, pub url: String, pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChordChartData {
    pub title: String, pub artist: String, pub source: String, pub source_url: String,
    pub key: Option<String>, pub capo: u8, pub tuning: Option<String>, pub rating: f64, pub votes: u64,
    pub match_confidence: String, pub content: String, pub content_format: String,
    pub voicings: HashMap<String, Vec<ChordVoicing>>, pub versions: Vec<ChordChartVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetMusicTrackInfo { pub index: usize, pub name: String, pub instrument: String, pub is_grand_staff: bool, pub has_tab: bool }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetMusicVersion {
    pub id: String, pub title: String, pub artist: String, pub source: String, pub url: String, pub format: String, pub has_tab: bool, pub has_sheet: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SheetMusicData {
    pub title: String, pub artist: String, pub source: String, pub source_url: String, pub format: String,
    pub data: String, pub is_base64: bool, pub key_signature: Option<String>, pub time_signature: Option<String>,
    pub tempo_bpm: Option<u16>, pub match_confidence: String, pub has_tab: bool, pub has_grand_staff: bool,
    pub tracks: Vec<SheetMusicTrackInfo>, pub versions: Vec<SheetMusicVersion>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LyricsChordConfig {
    pub enabled: bool, pub instrument: String, pub pitch_mode: String, pub show_chord_bar: bool,
    pub view_preference: String, pub lookahead_clarity: bool, pub notation_mode: String, pub sheet_zoom: u16,
}
impl Default for LyricsChordConfig {
    fn default() -> Self {
        Self { enabled: false, instrument: "guitar".into(), pitch_mode: "capo".into(), show_chord_bar: true, view_preference: "auto".into(), lookahead_clarity: true, notation_mode: "chords".into(), sheet_zoom: 100 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemoryEntry { pub pid: u32, pub role: String, pub private_ws_mb: f64, pub working_set_mb: f64 }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeMemoryStats {
    pub total_private_ws_mb: f64, pub total_working_set_mb: f64, pub rust_mb: f64, pub webview_mb: f64,
    pub process_count: usize, pub processes: Vec<ProcessMemoryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealth { pub id: String, pub name: String, pub ok: bool, pub latency_ms: u64, pub detail: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmProfile {
    pub id: String, pub custom_id: String, pub display_name: String, pub image: Option<String>,
    pub is_plus: bool, pub bio: Option<String>, pub privacy_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmSummary { pub count: u64, pub duration_ms: u64, pub avg_track_ms: u64, pub range: String, pub privacy_restricted: bool }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmRecentItem { pub end_time: String, pub platform: String, pub track: Track }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmTopTrack { pub position: u32, pub streams: u64, pub played_ms: u64, pub track: Track }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmTopArtist { pub position: u32, pub streams: u64, pub played_ms: u64, pub name: String, pub image: Option<String>, pub genres: Vec<String> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmTopAlbum { pub position: u32, pub streams: u64, pub played_ms: u64, pub name: String, pub artist: String, pub image: Option<String> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFmDashboard {
    pub profile: StatsFmProfile, pub currently_playing: Option<Track>, pub summary: StatsFmSummary,
    pub recent: Vec<StatsFmRecentItem>, pub top_tracks: Vec<StatsFmTopTrack>,
    pub top_artists: Vec<StatsFmTopArtist>, pub top_albums: Vec<StatsFmTopAlbum>, pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String, pub name: String, pub created_at: String,
    #[serde(default)] pub updated_at_ms: u64,
    #[serde(default)] pub source: String,
    #[serde(default)] pub artwork_url: String,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LinkedAccounts {
    pub soundcloud_handle: String, pub soundcloud_token: String, pub soundcloud_client_id: String,
    pub spotify_token: String, pub youtube_cookie: String, pub youtube_po_token: String,
    pub invidious_instance: String, pub audius_handle: String, pub jamendo_client_id: String,
    pub listenbrainz_user: String, pub provider_order: Vec<String>, pub disabled_providers: Vec<String>,
    pub auto_radio: bool,
}
impl Default for LinkedAccounts {
    fn default() -> Self {
        Self {
            soundcloud_handle: String::new(), soundcloud_token: String::new(), soundcloud_client_id: String::new(),
            spotify_token: String::new(), youtube_cookie: String::new(), youtube_po_token: String::new(),
            invidious_instance: String::new(), audius_handle: String::new(), jamendo_client_id: String::new(),
            listenbrainz_user: String::new(),
            provider_order: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"].into_iter().map(str::to_string).collect(),
            disabled_providers: Vec::new(), auto_radio: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShaderConfig { pub id: String, pub reactivity: f32, pub speed: f32, pub frost: u32, pub calm: f32, pub paused: bool }
impl Default for ShaderConfig {
    fn default() -> Self { Self { id: "liquid-glass".into(), reactivity: 0.85, speed: 1.0, frost: 18, calm: 0.42, paused: false } }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqConfig {
    pub preset: String, pub bands: Vec<f32>, pub enabled: bool, pub limiter: bool, pub spatial_width: f32,
    pub playback_rate: f32, pub preserves_pitch: bool, pub crossfade_sec: u32, pub preamp_db: f32, pub auto_headroom: bool,
}
impl Default for EqConfig {
    fn default() -> Self {
        Self { preset: "Flat".into(), bands: vec![0.0; 10], enabled: true, limiter: true, spatial_width: 0.0, playback_rate: 1.0, preserves_pitch: true, crossfade_sec: 0, preamp_db: 0.0, auto_headroom: true }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomThemePreset {
    pub id: String, pub name: String, pub polarity: String, pub accent: String, pub base: String, pub secondary: String, pub default_shader: String,
}
impl Default for CustomThemePreset {
    fn default() -> Self {
        Self { id: String::new(), name: "Custom Theme".into(), polarity: "dark".into(), accent: "#e87a3e".into(), base: "#0c0b0a".into(), secondary: "#f3b075".into(), default_shader: "liquid-glass".into() }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppearanceConfig {
    pub material: String, pub glass_clarity: f32, pub specular_sheen: f32, pub corner_scale: String,
    pub density: String, pub performance_mode: String, pub beat_motion: String, pub custom_accent: String,
    pub custom_themes: Vec<CustomThemePreset>,
}
impl Default for AppearanceConfig {
    fn default() -> Self {
        Self { material: "liquid-glass".into(), glass_clarity: 0.54, specular_sheen: 0.90, corner_scale: "apple".into(), density: "comfortable".into(), performance_mode: "balanced".into(), beat_motion: "pulse".into(), custom_accent: String::new(), custom_themes: Vec::new() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginStateEntry {
    pub id: String, pub enabled: bool, pub approved_permissions: Vec<String>, pub settings: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfileSocialLink { pub label: String, pub url: String }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UserProfile {
    pub display_name: String, pub pronouns: String, pub bio: String, pub status_emoji: String,
    pub status_text: String, pub location: String, pub favorite_genres: Vec<String>, pub badges: Vec<String>,
    pub avatar_mode: String, pub avatar_image: String, pub avatar_emoji: String, pub avatar_gradient: String,
    pub avatar_shape: String, pub avatar_frame: String, pub banner_mode: String, pub banner_image: String,
    pub banner_gradient: String, pub banner_focal_y: u8, pub profile_accent: String, pub card_style: String,
    pub pinned_track: Option<Track>, pub pinned_playlist_ids: Vec<String>, pub social_links: Vec<ProfileSocialLink>,
    pub show_now_playing: bool, pub show_stats_summary: bool,
}
impl Default for UserProfile {
    fn default() -> Self {
        Self {
            display_name: String::new(), pronouns: String::new(), bio: String::new(), status_emoji: String::new(),
            status_text: String::new(), location: String::new(), favorite_genres: Vec::new(), badges: Vec::new(),
            avatar_mode: "initials".into(), avatar_image: String::new(), avatar_emoji: String::new(), avatar_gradient: "sunset".into(),
            avatar_shape: "squircle".into(), avatar_frame: "none".into(), banner_mode: "gradient".into(), banner_image: String::new(),
            banner_gradient: "aurora".into(), banner_focal_y: 50, profile_accent: String::new(), card_style: "glass".into(),
            pinned_track: None, pinned_playlist_ids: Vec::new(), social_links: Vec::new(), show_now_playing: true, show_stats_summary: true,
        }
    }
}

fn is_valid_https_url(raw: &str) -> bool {
    raw.len() <= 512 && url::Url::parse(raw).map(|u| u.scheme() == "https").unwrap_or(false)
}
fn is_valid_profile_img(t: &str, max_bytes: usize) -> bool {
    if t.is_empty() { return true; }
    if let Some(rest) = t.strip_prefix("data:image/") {
        return (rest.starts_with("webp;base64,") || rest.starts_with("jpeg;base64,") || rest.starts_with("png;base64,")) && t.len() <= max_bytes;
    }
    is_valid_https_url(t)
}
fn is_valid_hex_accent(s: &str) -> bool {
    s.is_empty() || (s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit()))
}
fn cap_str_ok(s: &str, max: usize, nl: bool) -> bool {
    s.trim() == s && s.chars().count() <= max && !s.chars().any(|c| c.is_control() && !(nl && c == '\n'))
}
fn trim_cap_in_place(s: &mut String, max: usize, nl: bool) {
    if !cap_str_ok(s, max, nl) {
        let cleaned: String = s.chars().filter(|c| !c.is_control() || (nl && *c == '\n')).take(max).collect();
        *s = cleaned.trim().to_string();
    }
}

impl UserProfile {
    pub fn is_sanitized(&self) -> bool {
        cap_str_ok(&self.display_name, 48, false) && cap_str_ok(&self.pronouns, 24, false)
            && cap_str_ok(&self.bio, 280, true) && cap_str_ok(&self.status_emoji, 8, false)
            && cap_str_ok(&self.status_text, 60, false) && cap_str_ok(&self.location, 48, false)
            && cap_str_ok(&self.avatar_emoji, 8, false) && cap_str_ok(&self.avatar_gradient, 40, false)
            && cap_str_ok(&self.banner_gradient, 40, false) && self.banner_focal_y <= 100
            && matches!(self.avatar_mode.as_str(), "initials" | "image" | "emoji" | "gradient")
            && matches!(self.avatar_shape.as_str(), "squircle" | "circle" | "rounded" | "hex")
            && matches!(self.avatar_frame.as_str(), "none" | "accent-ring" | "aurora-ring" | "vinyl-groove" | "glass-halo")
            && matches!(self.banner_mode.as_str(), "shader" | "gradient" | "image" | "solid")
            && matches!(self.card_style.as_str(), "glass" | "elevated" | "minimal" | "spotlight")
            && is_valid_hex_accent(&self.profile_accent)
            && self.avatar_image.trim() == self.avatar_image && is_valid_profile_img(&self.avatar_image, 96 * 1024)
            && self.banner_image.trim() == self.banner_image && is_valid_profile_img(&self.banner_image, 170 * 1024)
            && self.favorite_genres.len() <= 6 && self.favorite_genres.iter().all(|g| !g.is_empty() && cap_str_ok(g, 24, false))
            && self.badges.len() <= 4 && self.badges.iter().all(|b| !b.is_empty() && cap_str_ok(b, 24, false))
            && self.pinned_playlist_ids.len() <= 4 && self.pinned_playlist_ids.iter().all(|id| !id.trim().is_empty())
            && self.social_links.len() <= 4
            && self.social_links.iter().all(|l| !l.label.is_empty() && cap_str_ok(&l.label, 24, false) && l.url.trim() == l.url && is_valid_https_url(&l.url))
    }

    pub fn sanitize(&mut self) {
        if self.is_sanitized() { return; }
        trim_cap_in_place(&mut self.display_name, 48, false); trim_cap_in_place(&mut self.pronouns, 24, false);
        trim_cap_in_place(&mut self.bio, 280, true); trim_cap_in_place(&mut self.status_emoji, 8, false);
        trim_cap_in_place(&mut self.status_text, 60, false); trim_cap_in_place(&mut self.location, 48, false);
        trim_cap_in_place(&mut self.avatar_emoji, 8, false); trim_cap_in_place(&mut self.avatar_gradient, 40, false);
        trim_cap_in_place(&mut self.banner_gradient, 40, false);
        self.banner_focal_y = self.banner_focal_y.min(100);
        if !matches!(self.avatar_mode.as_str(), "initials" | "image" | "emoji" | "gradient") { self.avatar_mode = "initials".into(); }
        if !matches!(self.avatar_shape.as_str(), "squircle" | "circle" | "rounded" | "hex") { self.avatar_shape = "squircle".into(); }
        if !matches!(self.avatar_frame.as_str(), "none" | "accent-ring" | "aurora-ring" | "vinyl-groove" | "glass-halo") { self.avatar_frame = "none".into(); }
        if !matches!(self.banner_mode.as_str(), "shader" | "gradient" | "image" | "solid") { self.banner_mode = "gradient".into(); }
        if !matches!(self.card_style.as_str(), "glass" | "elevated" | "minimal" | "spotlight") { self.card_style = "glass".into(); }
        if !is_valid_hex_accent(&self.profile_accent) { self.profile_accent.clear(); }
        for (raw, max_b) in [(&mut self.avatar_image, 96 * 1024), (&mut self.banner_image, 170 * 1024)] {
            let t = raw.trim();
            if !t.is_empty() && is_valid_profile_img(t, max_b) { *raw = t.to_string(); } else { raw.clear(); }
        }
        self.favorite_genres.retain_mut(|g| { trim_cap_in_place(g, 24, false); !g.is_empty() });
        self.favorite_genres.truncate(6);
        self.badges.retain_mut(|b| { trim_cap_in_place(b, 24, false); !b.is_empty() });
        self.badges.truncate(4);
        self.pinned_playlist_ids.retain(|id| !id.trim().is_empty());
        self.pinned_playlist_ids.truncate(4);
        self.social_links.retain_mut(|l| {
            trim_cap_in_place(&mut l.label, 24, false);
            let u = l.url.trim();
            if !l.label.is_empty() && is_valid_https_url(u) { l.url = u.to_string(); true } else { false }
        });
        self.social_links.truncate(4);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedState {
    pub theme_id: String, pub shader: ShaderConfig, pub appearance: AppearanceConfig, pub eq: EqConfig,
    pub lyrics_chords: LyricsChordConfig, pub volume: f32, pub muted: bool, pub shuffle: bool, pub repeat: String,
    pub statsfm_handle: String, pub statsfm_token: String, pub accounts: LinkedAccounts,
    pub favorites: Vec<Track>, pub playlists: Vec<Playlist>, pub recent_searches: Vec<String>,
    pub plugins: Vec<PluginStateEntry>, pub user_profile: UserProfile,
}
impl Default for PersistedState {
    fn default() -> Self {
        Self {
            theme_id: "obsidian-ember".into(), shader: ShaderConfig::default(), appearance: AppearanceConfig::default(),
            eq: EqConfig::default(), lyrics_chords: LyricsChordConfig::default(), volume: 0.85, muted: false,
            shuffle: false, repeat: "off".into(), statsfm_handle: String::new(), statsfm_token: String::new(),
            accounts: LinkedAccounts::default(), favorites: Vec::new(), playlists: Vec::new(),
            recent_searches: Vec::new(), plugins: Vec::new(), user_profile: UserProfile::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStatus {
    pub mode: String, pub signed_in: bool, pub username: Option<String>, pub sync_server_url: String,
    pub sync_mode: String, pub custom_sync_server_url: String, pub needs_cloud_link: bool, pub sync_state: String,
    pub revision: u64, pub last_synced_at: Option<String>, pub pending_sync: bool,
    pub encryption_label: String, pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncServerHealth { pub ok: bool, pub storage_configured: bool, pub zero_knowledge: bool, pub url: String, pub message: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountAuthResponse { pub status: AccountStatus, pub state: PersistedState }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult { pub status: AccountStatus, pub state: Option<PersistedState>, pub changed: bool }

/// Shared binary field feeder implemented by both `store::Fnv64` and `account_sync::BufSha256`.
pub(crate) trait StateFeed {
    fn feed_bytes(&mut self, b: &[u8]);
    #[inline] fn u64(&mut self, v: u64) { self.feed_bytes(&v.to_le_bytes()); }
    #[inline] fn u32(&mut self, v: u32) { self.feed_bytes(&v.to_le_bytes()); }
    #[inline] fn f32(&mut self, v: f32) { self.u32(if v.is_nan() { 0x7fc0_0000 } else if v == 0.0 { 0 } else { v.to_bits() }); }
    #[inline] fn str(&mut self, s: &str) { self.u64(s.len() as u64); self.feed_bytes(s.as_bytes()); }
    #[inline] fn opt_str(&mut self, s: &Option<String>) {
        match s { Some(v) => { self.feed_bytes(&[1]); self.str(v); } None => self.feed_bytes(&[0]) }
    }
    fn track(&mut self, t: &Track) {
        self.str(&t.id); self.str(&t.title); self.str(&t.artist); self.str(&t.album);
        self.u64(t.duration_ms); self.str(&t.artwork_url); self.u32(t.provider as u32);
        self.str(&t.source_id); self.str(&t.external_url); self.opt_str(&t.played_at); self.opt_str(&t.platform);
    }
    fn user_profile(&mut self, p: &UserProfile) {
        for s in [&p.display_name, &p.pronouns, &p.bio, &p.status_emoji, &p.status_text, &p.location] { self.str(s); }
        self.u64(p.favorite_genres.len() as u64); for g in &p.favorite_genres { self.str(g); }
        self.u64(p.badges.len() as u64); for b in &p.badges { self.str(b); }
        for s in [&p.avatar_mode, &p.avatar_image, &p.avatar_emoji, &p.avatar_gradient, &p.avatar_shape, &p.avatar_frame, &p.banner_mode, &p.banner_image, &p.banner_gradient] { self.str(s); }
        self.u32(p.banner_focal_y as u32); self.str(&p.profile_accent); self.str(&p.card_style);
        match &p.pinned_track { Some(t) => { self.feed_bytes(&[1]); self.track(t); } None => self.feed_bytes(&[0]) }
        self.u64(p.pinned_playlist_ids.len() as u64); for id in &p.pinned_playlist_ids { self.str(id); }
        self.u64(p.social_links.len() as u64); for l in &p.social_links { self.str(&l.label); self.str(&l.url); }
        self.u32(((p.show_now_playing as u32) << 1) | (p.show_stats_summary as u32));
    }
    fn shader(&mut self, s: &ShaderConfig) {
        self.str(&s.id); self.f32(s.reactivity); self.f32(s.speed); self.u32(s.frost); self.f32(s.calm); self.u32(s.paused as u32);
    }
    fn custom_themes(&mut self, themes: &[CustomThemePreset]) {
        self.u64(themes.len() as u64);
        for c in themes { for s in [&c.id, &c.name, &c.polarity, &c.accent, &c.base, &c.secondary, &c.default_shader] { self.str(s); } }
    }
    fn eq(&mut self, e: &EqConfig) {
        self.str(&e.preset); self.u64(e.bands.len() as u64); for &b in &e.bands { self.f32(b); }
        self.u32(e.enabled as u32); self.u32(e.limiter as u32); self.f32(e.spatial_width);
        self.f32(e.playback_rate); self.u32(e.preserves_pitch as u32); self.u32(e.crossfade_sec);
        self.f32(e.preamp_db); self.u32(e.auto_headroom as u32);
    }
    fn lyrics_chords(&mut self, l: &LyricsChordConfig) {
        self.u32(l.enabled as u32); self.str(&l.instrument); self.str(&l.pitch_mode);
        self.u32(l.show_chord_bar as u32); self.str(&l.view_preference); self.u32(l.lookahead_clarity as u32);
        self.str(&l.notation_mode); self.u32(l.sheet_zoom as u32);
    }
    fn playlists(&mut self, pls: &[Playlist]) {
        self.u64(pls.len() as u64);
        for pl in pls {
            self.str(&pl.id); self.str(&pl.name); self.str(&pl.created_at); self.u64(pl.updated_at_ms);
            self.str(&pl.source); self.str(&pl.artwork_url);
            self.u64(pl.tracks.len() as u64); for t in &pl.tracks { self.track(t); }
        }
    }
    fn plugins(&mut self, plugs: &[PluginStateEntry]) {
        self.u64(plugs.len() as u64);
        for p in plugs {
            self.str(&p.id); self.u32(p.enabled as u32);
            self.u64(p.approved_permissions.len() as u64); for perm in &p.approved_permissions { self.str(perm); }
            self.u64(p.settings.len() as u64);
            for (k, val) in &p.settings {
                self.str(k);
                if let Ok(v) = serde_json::to_vec(val) { self.u64(v.len() as u64); self.feed_bytes(&v); }
                else { self.u64(0); }
            }
        }
    }
}
