export interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  timestamp: number;
}

export interface Alert {
  id: string;
  symbol: string;
  // 'IV' is the earlier momentum-only signal (MACD curl + support/resistance
  // confluence, no RSI divergence) - fires before TTTF/DTTF/STTF's full confirmation.
  // 'ORB' is opening-range-breakout continuation, hard-gated on daily trend.
  // 'DIV' is RSI divergence confirmed by histogram deceleration rather than
  // a confirmed MACD cross - a lower-confidence, earlier reversal read than
  // TTTF/DTTF/STTF, added 2026-07-15.
  // TTTF/DTTF/STTF = Triple/Double/Single-index Triple Time Frame.
  ttf_status: 'TTTF' | 'DTTF' | 'STTF' | 'IV' | 'ORB' | 'DIV';
  rsi_divergence: 'bullish' | 'bearish' | null; // null for IV alerts
  macd_curl: 'bullish' | 'bearish';
  indices_triggered: string[];
  entry_price: number;
  entry_time: string;
  target_50ema: number;
  // IV-specific fields
  confluence_type?: 'pdh_rejection' | 'pdl_bounce' | 'or_rejection' | 'gap_fill_target' | null;
  confluence_level?: number | null;
  confidence?: number | null;
  // Support/resistance levels - populated whenever available, not IV-exclusive
  pdh?: number | null;
  pdl?: number | null;
  pdc?: number | null;
  orh?: number | null;
  orl?: number | null;
  gap_up?: boolean | null;
  gap_down?: boolean | null;
  stop_loss_price?: number | null;
  orb_breakout_direction?: 'bullish' | 'bearish' | null;
  top_bottom_pattern?: string;
  timestamp: string;
  created_at: string;
}

export interface ProfitTarget {
  id: string;
  day_trade_alert_id: string;
  symbol: string;
  entry_price: number;
  entry_time: string;
  target_50ema_price: number;
  target_hit_at?: string;
  stop_loss_price: number | null;
  milestone_10_price: number | null;
  milestone_10_hit_at: string | null;
  milestone_20_price: number | null;
  milestone_20_hit_at: string | null;
  milestone_30_price: number | null;
  milestone_30_hit_at: string | null;
  max_favorable_price: number | null;
  max_favorable_pct: number | null;
  max_favorable_at: string | null;
  status: 'open' | 'target_hit' | 'expired' | 'stopped_out';
  stopped_out_at: string | null;
  created_at: string;
}

export interface UserPreferences {
  id: string;
  user_id: string;
  notification_type: 'push' | 'sms' | 'both';
  fcm_token?: string;
  sector_filters: string[];
  created_at: string;
}

export interface TechnicalIndicators {
  rsi: number[];
  macd: { line: number[]; signal: number[]; histogram: number[] };
}

export interface IndicatorSnapshot {
  id: string;
  symbol: string;
  category: 'day_trade' | 'swing';
  close_price: number;
  open_price: number | null;
  high_price: number | null;
  low_price: number | null;
  volume: number | null;
  atr: number | null;
  rsi: number | null;
  macd_line: number | null;
  macd_signal: number | null;
  macd_histogram: number | null;
  ema_9: number | null;
  ema_50: number | null;
  ema_200: number | null;
  vwap: number | null;
  candlestick_pattern: string | null;
  candlestick_direction: 'bullish' | 'bearish' | 'neutral' | null;
  timestamp: string;
  created_at: string;
}

export interface Watchlist {
  id: string;
  user_id: string;
  symbol: string;
  type: 'day_trade' | 'swing';
  created_at: string;
}

export interface SectorUniverseRow {
  symbol: string;
  sector: string;
}

export interface DailyLevel {
  symbol: string;
  pdh: number;
  pdl: number;
  pdc: number;
  avg_volume_20d: number | null;
}

export interface ExecutionSettings {
  id: number;
  is_enabled: boolean;
  min_confidence: number;
  risk_pct: number;
  min_qty: number;
  max_qty: number;
  min_account_equity: number;
  max_account_equity: number;
  hard_stop_pct: number;
  updated_at: string;
}

// Phase 1 ATR outcome for one alert leg (atr_outcomes table). Scoring rules:
// server/scoring/atrScorer.ts.
export interface AtrOutcome {
  source: string;
  source_id: string;
  alert_id: string | null;
  alert_type: string;
  symbol: string;
  direction: 'bullish' | 'bearish';
  alert_time: string;
  entry_price: number;
  scoring_status: string;
  atr_at_alert: number | null;
  tp1_price: number | null;
  tp2_price: number | null;
  tp3_price: number | null;
  stop_price: number | null;
  outcome: 'win' | 'loss' | 'no_result' | null;
  no_result_reason: string | null;
  max_tp_reached: number | null;
  time_to_outcome_sec: number | null;
  r_multiple_flat: number | null;
  r_multiple_scaled: number | null;
  same_bar_tie: boolean;
  is_setup_start: boolean;
}

export interface ScoreboardRow {
  source: string;
  alert_type: string;
  n: number;
  wins: number;
  losses: number;
  no_result: number;
  no_result_close: number;
  tp1: number;
  tp2: number;
  tp3: number;
  ties: number;
  sum_r_flat: number;
  sum_r_scaled: number;
  sum_win_r_scaled: number;
}

// Phase 3 graded S/R level (sr_levels). Counts are from 5m tests.
export interface SrLevel {
  level_key: string;
  symbol: string;
  kind: 'zone' | 'whole_dollar';
  price: number;
  zone_low: number;
  zone_high: number;
  sources: string[];
  source_timeframes: string[];
  tests_5m: number;
  holds_5m: number;
  breaks_5m: number;
  fakeouts_5m: number;
  strength: number | null;
  last_test_at: string | null;
  flipped_at: string | null;
  last_session: string;
}

// Phase 4: HA-RSI TTF alert (ha_rsi_alerts).
export interface HaRsiAlert {
  id: string;
  alert_key: string;
  kind: 'entry' | 'upgrade';
  source: 'live' | 'official' | 'backfill';
  symbol: string;
  feed: 'iex' | 'sip';
  mode: 'closed' | 'repaint' | 'closed5';
  candles: 'ha' | 'regular';
  direction: 'bullish' | 'bearish';
  alert_time: string;
  entry_price: number;
  rsi_ha_1m: number | null; rsi_ha_3m: number | null; rsi_ha_5m: number | null;
  rsi_reg_1m: number | null; rsi_reg_3m: number | null; rsi_reg_5m: number | null;
  f_divergence: boolean; f_horizontal: boolean; f_diagonal: boolean; f_diagonal_touch3: boolean; f_diagonal_two_point: boolean;
  f_whole_dollar: boolean; f_gex: boolean; f_ha_flip: boolean;
  koala_score: number;
  factor_count: number;
  high_confluence: boolean;
  grok_high: boolean;
  details: Record<string, any>;
  atr_5m: number | null; tp1: number | null; tp2: number | null; tp3: number | null; stop: number | null;
  context: Record<string, any>;
  chart: { t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; haO: number[]; haC: number[]; rsiHa: number[]; rsiReg: number[]; lines: Array<{ kind: string; role: string; valueAtLastBar: number; slopePerBar: number; startBarsAgo?: number }> };
  option_symbol: string | null;
  option: Record<string, any> | null;
  sr_stale: boolean;
}

export interface HaRsiFactorStat {
  factor: string;
  present: boolean;
  n: number;
  wins: number;
  losses: number;
  no_result: number;
  tp1: number;
  tp2: number;
  tp3: number;
  sum_r_flat: number;
  sum_r_scaled: number;
}

// Phase 5: ESTIMATED GEX (dealer positioning assumed, not observed).
export interface GexNode { rank: number; strike: number; netGex: number; sign: 1 | -1 }

export interface GexProfileRow {
  applies_to: string;
  underlying: string;
  snapshot_date: string;
  spot: number;
  oi_date: string | null;
  convention: string;
  daily_atr: number | null;
  total_net_gex: number;
  king_strike: number | null;
  king_net_gex: number | null;
  top_nodes: GexNode[];
}

export interface GexKingTouch {
  id: string;
  source: 'live' | 'official';
  feed: 'iex' | 'sip';
  underlying: string;
  session_date: string;
  touch_time: string;
  king_strike: number;
  king_net_gex: number;
  king_sign: 1 | -1;
  approach: 'from_below' | 'from_above';
  entry_price: number;
  expected: 'fade' | 'break';
  expected_direction: 'bullish' | 'bearish';
}
