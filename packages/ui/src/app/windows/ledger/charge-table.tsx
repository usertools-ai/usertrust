// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * How one call's cost adds up, as a table: each tier's tokens, the rate applied and their product, a row for each
 * provider tool fee the record carries, then the sum, the whole usertokens it rounds up to and the cost the record
 * carries. The figures are `chargeOf`'s; nothing is summed here. A count or rate the record does not carry reads "not recorded", never 0, and a charge with one missing
 * prints no sum.
 */

import { type Charge, type ChargeFee, type ChargeLine, chargeOf } from "../../../shared/charge.js";
import { usageView } from "../../../shared/display.js";
import { formatUt } from "../../../shared/format.js";
import { amountOf, type LedgerRow } from "../../../shared/rows.js";

const NOT_RECORDED = "not recorded";
/** The one kind of record that is a call, and so the only one with tokens to add up. */
const CALL_KIND = "llm_call";

/** An exact usertoken figure as written by `chargeOf` (plain digits), with its whole part grouped and its unit. */
function exactUt(text: string): string {
	const [whole = "0", fraction] = text.split(".");
	const head = BigInt(whole).toLocaleString("en-US");
	return `${fraction === undefined ? head : `${head}.${fraction}`} UT`;
}

/** The count and rate of one row; `null` where the record carries none. */
type Cells = Pick<ChargeLine, "count" | "ratePer1k">;

const tokens = (n: number | null): string => n?.toLocaleString("en-US") ?? NOT_RECORDED;

/**
 * A rate as it was recorded, written like the other figures: every digit, the whole part grouped, never an exponent.
 * The digits are the shortest that read back as the same number, which for a recorded rate are the ones it was
 * written with, so nothing is rounded away: 1250 is "1,250 UT" and 1e-7 is "0.0000001 UT".
 */
function rate(n: number | null): string {
	if (n === null) return NOT_RECORDED;
	const [mantissa = "", exponent = "0"] = String(n).split("e");
	const [whole = "", fraction = ""] = mantissa.split(".");
	const digits = whole + fraction;
	// Where the decimal point falls among the digits once the exponent is applied.
	const point = whole.length + Number(exponent);
	if (point <= 0) return exactUt(`0.${"0".repeat(-point)}${digits}`);
	if (point >= digits.length) return exactUt(digits.padEnd(point, "0"));
	return exactUt(`${digits.slice(0, point)}.${digits.slice(point)}`);
}

/** A product in usertokens with its dollars under it; a long dash when there is none to print. */
function Cost(props: { ut: string | null; usd: string | null }): React.JSX.Element {
	if (props.ut === null) return <td className="na">—</td>;
	return (
		<td>
			{exactUt(props.ut)}
			<small>{props.usd}</small>
		</td>
	);
}

/** The 1-hour share of a cache write as the row carries it, when its tier could not be priced because of it. */
function unusableShare(line: ChargeLine, row: LedgerRow): Cells | null {
	const share = row.cacheWrite1h;
	if (line.tier !== "cacheWrite" || line.parts.length > 0 || share === undefined) return null;
	if (line.count === null || line.ratePer1k === null) return null;
	const count = amountOf(share.tokens, true) ?? null;
	return { count, ratePer1k: amountOf(share.ratePer1k, false) ?? null };
}

/** What keeps a charge from being added up, by name: "the cache-read rate", "the 1-hour cache-write token count". */
function missing(charge: Charge, row: LedgerRow): string[] {
	const names: string[] = [];
	for (const line of charge.lines) {
		const tier = line.label.toLowerCase().replace(" ", "-");
		if (line.count === null) names.push(`the ${tier} token count`);
		if (line.ratePer1k === null) names.push(`the ${tier} rate`);
		const share = unusableShare(line, row);
		if (share !== null && share.count === null) names.push(`the 1-hour ${tier} token count`);
		if (share !== null && share.ratePer1k === null) names.push(`the 1-hour ${tier} rate`);
	}
	for (const fee of charge.fees ?? []) {
		const tool = fee.tool === "web_search" ? "web-search" : "tool-fee";
		if (fee.count === null) names.push(`the ${tool} count`);
		if (fee.ratePer1k === null) names.push(`the ${tool} rate`);
	}
	return names;
}

/** Where a web search count came from, in words. */
const SEARCH_SOURCES = {
	provider: "reported by the provider",
	counted: "counted from the response",
} as const;

/** One provider tool fee: its uses, named so the Tokens column does not read them as tokens, its rate and product. */
function FeeRow(props: { fee: ChargeFee }): React.JSX.Element {
	const { fee } = props;
	const unit = fee.tool === "web_search" ? "search" : "use";
	const uses =
		fee.count === null
			? NOT_RECORDED
			: `${fee.count.toLocaleString("en-US")} ${unit}${fee.count === 1 ? "" : unit === "search" ? "es" : "s"}`;
	return (
		<tr>
			<th scope="row">{fee.label}</th>
			<td>{uses}</td>
			<td>{rate(fee.ratePer1k)}</td>
			<Cost ut={fee.utText} usd={fee.usdText} />
		</tr>
	);
}

/**
 * The sentence for the sum, only where the rows under the tiers need words: a fractional sum rounded up and a whole
 * sum recorded as it is are told by the rows alone (`text` is null). A whole sum that computes one higher is the
 * floating-point case: the terms are exactly a whole number in decimals and land a hair above it when summed as the
 * charge sums them, and a charge rounds up. `residue` is true only then.
 *
 * Nothing here says the record was charged an amount. The record carries the cost that was metered, and what the
 * ledger posted for a settled call can be less (a settlement is capped at its hold): so the record's own figure is
 * a recorded cost for every call. `held` is whether that figure is the one the tiers come to.
 */
function sumLine(
	sumText: string,
	computedUt: number,
	held: boolean,
): { text: string | null; residue: boolean } {
	const sum = exactUt(sumText);
	const computed = formatUt(computedUt);
	const whole = Number(sumText);
	if (sumText.includes(".")) return { text: null, residue: false };
	if (whole < 1 && computedUt === 1) {
		return { text: `Sum ${sum}. A charge is at least ${computed}.`, residue: false };
	}
	if (computedUt !== whole + 1) return { text: null, residue: false };
	const how = `computed in floating point, came out a hair above ${whole.toLocaleString("en-US")}, and`;
	return {
		// About this record only when its cost is that figure. A record that holds another figure gets the general
		// sentence about its tiers, and the difference is said below.
		text: held
			? `Sum ${sum}. Recorded ${computed}: the cost was ${how} charges round up.`
			: `Sum ${sum}. A charge of these tiers comes to ${computed}: it is ${how} charges round up.`,
		residue: true,
	};
}

/** A row under the tiers: a label across the first three columns and one figure, under the hook that names it. */
function Foot(props: { label: string; fig: string; value: string }): React.JSX.Element {
	return (
		<tr>
			<th scope="row" colSpan={3}>
				{props.label}
			</th>
			<td>
				<span data-fig={props.fig}>{props.value}</span>
			</td>
		</tr>
	);
}

/**
 * One row of tokens, rate and product: a tier, or (`part`) one of the two parts of a cache write under it. A tier
 * shown in two parts (`split`) was charged at two rates, so its own row prints none: its tokens and cost are totals.
 */
function Line(props: {
	label: string | null;
	part?: boolean;
	split?: boolean;
	of: Cells & Partial<Pick<ChargeLine, "utText" | "usdText">>;
}): React.JSX.Element {
	const { of } = props;
	return (
		<tr className={props.part === true ? "ut-lg-part" : undefined}>
			<th scope="row">{props.label}</th>
			<td>{tokens(of.count)}</td>
			{props.split === true ? (
				<td className="na" aria-label="two rates, below">
					—
				</td>
			) : (
				<td>{rate(of.ratePer1k)}</td>
			)}
			<Cost ut={of.utText ?? null} usd={of.usdText ?? null} />
		</tr>
	);
}

function TierRows(props: { line: ChargeLine; row: LedgerRow }): React.JSX.Element {
	const { line } = props;
	const share = unusableShare(line, props.row);
	return (
		<>
			<Line label={line.label} split={line.parts.length > 1} of={line} />
			{line.parts.length > 1 &&
				line.parts.map((part) => <Line key={part.label} label={part.label} part of={part} />)}
			{share !== null && <Line label="1-hour" part of={share} />}
		</>
	);
}

export function ChargeTable(props: { row: LedgerRow }): React.JSX.Element | null {
	const { row } = props;
	// Only a call is added up from tokens. Another kind of record can carry a cost and a model too (an outcome that
	// was never confirmed, a denial), and a table under it would read as a charge that was made.
	if (row.kind !== CALL_KIND) return null;
	const charge = chargeOf(row);
	const { costUt, sumText, computedUt, differenceUt } = charge;
	if (charge.state === "none" || costUt === null) return null;
	const priced = sumText !== null && computedUt !== null && differenceUt !== null;
	const sum = priced ? sumLine(sumText, computedUt, differenceUt === 0) : null;
	const lacking = charge.state === "partial" ? missing(charge, row) : [];
	return (
		<div className="ut-lg-charge">
			<table className="ut-lg-sums">
				<caption>How this cost adds up</caption>
				<thead>
					<tr>
						<th scope="col">Tier</th>
						<th scope="col">Tokens</th>
						<th scope="col">Rate per 1k</th>
						<th scope="col">Cost</th>
					</tr>
				</thead>
				<tbody>
					{charge.lines.map((line) => (
						<TierRows key={line.tier} line={line} row={row} />
					))}
					{charge.fees?.map((fee, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: the fees of one record, in its order, never reordered
						<FeeRow key={i} fee={fee} />
					))}
				</tbody>
				<tfoot>
					{priced && (
						<>
							<Foot label="Adds up to" fig="ledger.panel-sum-exact" value={exactUt(sumText)} />
							{sum?.residue === true && (
								<Foot
									label="Added by floating-point rounding"
									fig="ledger.panel-residue"
									value={formatUt(1)}
								/>
							)}
							<Foot
								label="Rounded up to a whole UT (minimum 1)"
								fig="ledger.panel-sum"
								value={formatUt(computedUt)}
							/>
						</>
					)}
					<Foot label="Recorded cost" fig="ledger.panel-cost" value={formatUt(costUt)} />
				</tfoot>
			</table>
			{charge.state === "no-counts" && (
				<p>No token counts are recorded for this cost, so it cannot be added up from tokens.</p>
			)}
			{charge.state === "partial" && (
				<p>
					Cannot be added up:{" "}
					{new Intl.ListFormat("en-GB", { type: "conjunction" }).format(lacking)}{" "}
					{lacking.length === 1 ? "was" : "were"} not recorded.
				</p>
			)}
			{priced && sum !== null && (sum.text !== null || differenceUt !== 0) && (
				<p className="ut-lg-sumnote">
					{sum.text}
					{sum.text !== null && differenceUt !== 0 && " "}
					{differenceUt !== 0 &&
						`The tiers${charge.fees === undefined ? "" : " and fees"} add up to ${formatUt(computedUt)}; the record holds ${formatUt(costUt)}; the recorded cost is ${formatUt(Math.abs(differenceUt))} ${differenceUt > 0 ? "higher" : "lower"}. Shown as recorded.`}
				</p>
			)}
			<p className="ut-lg-src">Pricing table version: {charge.version ?? NOT_RECORDED}</p>
			<p className="ut-lg-src">
				Usage source: {row.usageSource === undefined ? NOT_RECORDED : usageView(row).text}
			</p>
			{charge.fees
				?.filter((fee) => fee.tool === "web_search")
				.map((fee, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: the fees of one record, in its order, never reordered
					<p key={i} className="ut-lg-src">
						Web search count: {fee.source === null ? NOT_RECORDED : SEARCH_SOURCES[fee.source]}
					</p>
				))}
		</div>
	);
}
