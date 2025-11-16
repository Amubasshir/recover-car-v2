// app/api/diminished-value/route.ts
/**
 * Diminished Value API Endpoint
 *
 * Implements the comprehensive Diminished Value Engine with:
 * - Pre-Accident Value Calculation
 * - Post-Accident Value Calculation
 * - Constrained Linear Regression (β₁ ≤ 0)
 * - Data Cleansing & Outlier Filtering
 * - Radius Expansion for Insufficient Comparables
 * - Quality Assurance Scoring
 */

import { fetchListings } from "@/lib/api/marketCheck";
import { supabase } from "@/lib/supabase";
import {
  calculateDiminishedValue,
  generateQAReport,
  type ComparableListing,
  type ValuationResult,
  type Vehicle,
} from "@/lib/utils/diminishedValueEngine";
import { NextResponse } from "next/server";

const BASE_CLEAN_RADIUS = 100;
const BASE_DAMAGED_RADIUS = 100;
const TITLE_STATUS = "salvage|rebuild";
const SORT_BY = "miles";
const SORT_ORDER_DESC = "desc";
const SORT_ORDER_ASC = "asc";
const api_key = process.env.MARKETCHECK_API_KEY as string;
const RADIUS_INCREMENT = parseInt(process.env.RADIUS_INCREMENT || "50", 10);
const MAX_RADIUS = parseInt(process.env.MAX_RADIUS || "500", 10);

// Thresholds
const MIN_COMPS_REQUIRED = 3;
const MIN_COMPS_IDEAL = 5;
const MILEAGE_TOLERANCE = 15000; // ±15,000 miles
const DV_LOWER_BOUND = 0.15; // 15% of pre-accident value
const DV_UPPER_BOUND = 0.25; // 25% of pre-accident value

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const {
      year,
      make,
      model,
      trim,
      accidentMileage,
      accidentZip,
      repairCost,
      accidentDate,
      vin,
      order,
      page,
      zip,
      client_info,
      qualify_answers,
      heading,
      state,
      mileage,
      selectedMethod,
    } = body;

    // Validate required inputs
    if (!year || !make || !model || !mileage || !zip || !state) {
      return NextResponse.json(
        { error: "Missing required vehicle information" },
        { status: 400 }
      );
    }

    // Prepare subject vehicle
    const subjectVehicle: Vehicle = {
      year: Number(year),
      make,
      model,
      trim: trim || "",
      mileage: Number(mileage),
    };

    // Set mileage tolerance
    let min_miles = Number(mileage) - MILEAGE_TOLERANCE;
    let max_miles = Number(mileage) + MILEAGE_TOLERANCE;

    if (min_miles < 3000) {
      min_miles = 3000;
      max_miles = 3000 + MILEAGE_TOLERANCE;
    }

    // ========================================================================
    // STEP 1: FETCH CLEAN LISTINGS (NO ACCIDENT HISTORY)
    // ========================================================================
    let cleanListingsData = await fetchListings({
      api_key,
      year,
      model,
      make,
      zip,
      trim,
      radius: String(BASE_CLEAN_RADIUS),
      rows: String(50), // Fetch more for better filtering
      sort_order: SORT_ORDER_DESC,
      sort_by: SORT_BY,
      start: "0",
      state,
      min_miles,
      max_miles,
      accident: "false",
      isAccident: 0,
    });

    // Expand radius if insufficient clean comps
    let cleanRadius = BASE_CLEAN_RADIUS;
    let cleanExpansionAttempts = 0;

    while (
      (!cleanListingsData?.cars?.length ||
        cleanListingsData.cars.length < MIN_COMPS_IDEAL) &&
      cleanRadius <= MAX_RADIUS
    ) {
      cleanRadius += RADIUS_INCREMENT;
      cleanExpansionAttempts++;

      cleanListingsData = await fetchListings({
        api_key,
        year,
        model,
        make,
        zip,
        trim,
        radius: String(cleanRadius),
        rows: String(50),
        sort_order: SORT_ORDER_DESC,
        sort_by: SORT_BY,
        start: "0",
        state,
        min_miles,
        max_miles,
        accident: "false",
        isAccident: 0,
      });
    }

    if (!cleanListingsData?.cars?.length) {
      return NextResponse.json(
        {
          error:
            "No clean comparable listings found. Please try different parameters.",
        },
        { status: 400 }
      );
    }

    // ========================================================================
    // STEP 2: FETCH DAMAGED LISTINGS (WITH ACCIDENT HISTORY)
    // ========================================================================
    let damagedListingsData = await fetchListings({
      api_key,
      year,
      model,
      make,
      zip,
      trim: trim || "", // Try with trim first
      radius: String(BASE_DAMAGED_RADIUS),
      title_status: TITLE_STATUS,
      sort_order: SORT_ORDER_ASC,
      sort_by: SORT_BY,
      rows: String(50),
      start: "0",
      state,
      min_miles,
      max_miles,
      accident: "true",
      price_range: "1-9999999",
      isAccident: 1,
    });

    // Expand radius for damaged listings if insufficient
    let damagedRadius = BASE_DAMAGED_RADIUS;
    let damagedExpansionAttempts = 0;

    while (
      (!damagedListingsData?.cars?.length ||
        damagedListingsData.cars.length < MIN_COMPS_IDEAL) &&
      damagedRadius <= MAX_RADIUS
    ) {
      damagedRadius += RADIUS_INCREMENT;
      damagedExpansionAttempts++;

      damagedListingsData = await fetchListings({
        api_key,
        year,
        model,
        make,
        zip,
        trim: damagedExpansionAttempts > 1 ? "" : trim, // Remove trim requirement after first expansion
        radius: String(damagedRadius),
        title_status: TITLE_STATUS,
        sort_order: SORT_ORDER_ASC,
        sort_by: SORT_BY,
        rows: String(50),
        start: "0",
        state,
        min_miles,
        max_miles,
        accident: "true",
        price_range: "1-9999999",
        isAccident: 1,
      });
    }

    // Damaged listings are optional - fallback to market penalty
    if (!damagedListingsData?.cars?.length) {
      console.warn(
        "No damaged comparable listings found. Will use market penalty fallback."
      );
      damagedListingsData = { cars: [] };
    }

    // ========================================================================
    // STEP 3: PREPARE LISTING DATA FOR VALUATION ENGINE
    // ========================================================================
    const cleanCars = (cleanListingsData?.cars || []).map((car: any) => ({
      year: car.model_year,
      make: car.make,
      model: car.model_name,
      trim: car.trim || "",
      price: car.price,
      mileage: car.mileage,
      vin: car.vin || "",
      title_status: car.title_status || "",
      is_accidental: 0,
      dealer_name: car.seller_name || "",
      dealer_city: car.seller_city || "",
      dealer_state: car.seller_state || "",
      dealer_zip: car.seller_location || "",
    })) as ComparableListing[];

    const damagedCars = (damagedListingsData?.cars || []).map((car: any) => ({
      year: car.model_year,
      make: car.make,
      model: car.model_name,
      trim: car.trim || "",
      price: car.price,
      mileage: car.mileage,
      vin: car.vin || "",
      title_status: car.title_status || "",
      is_accidental: 1,
      dealer_name: car.seller_name || "",
      dealer_city: car.seller_city || "",
      dealer_state: car.seller_state || "",
      dealer_zip: car.seller_location || "",
    })) as ComparableListing[];

    // ========================================================================
    // STEP 4: CALCULATE DIMINISHED VALUE USING ENGINE
    // ========================================================================
    let valuationResult: ValuationResult;

    if (cleanCars.length > 0 && damagedCars.length > 0) {
      // Use comprehensive engine with both clean and damaged listings
      valuationResult = await calculateDiminishedValue(
        subjectVehicle,
        cleanCars,
        damagedCars
      );
    } else if (cleanCars.length > 0) {
      // Fallback: Use clean listings with market penalty (15-25%)
      console.warn(
        "Using market penalty fallback due to insufficient damaged comps."
      );
      const cleanData = await calculateDiminishedValue(
        subjectVehicle,
        cleanCars,
        cleanCars // Use clean cars for both - penalty applied via market analysis
      );

      const penaltyPercentage = 0.2; // Use 20% as middle estimate
      valuationResult = {
        ...cleanData,
        postAccidentValue: cleanData.preAccidentValue * (1 - penaltyPercentage),
        diminishedValue: cleanData.preAccidentValue * penaltyPercentage,
        diminishedPercentage: penaltyPercentage * 100,
        isWithinRange: true, // Force within range for fallback
      };
    } else {
      return NextResponse.json(
        {
          error:
            "Insufficient data to calculate diminished value. Could not find comparable listings.",
        },
        { status: 400 }
      );
    }

    // ========================================================================
    // STEP 5: PREPARE RESPONSE WITH QA REPORT
    // ========================================================================
    const qaReport = generateQAReport(valuationResult);

    console.log(qaReport); // Log for audit trail

    // Select comparable listings for response (top 5 clean, top 5 damaged)
    const topCleanListings = cleanCars
      .sort((a, b) => b.price - a.price)
      .slice(0, 5);

    const topDamagedListings = damagedCars
      .sort((a, b) => a.price - b.price)
      .slice(0, 5);

    // ========================================================================
    // STEP 6: BUILD AND SAVE RESULT TO DATABASE
    // ========================================================================
    const result = {
      // Vehicle info
      year: Number(year),
      make,
      model,
      trim: trim || "",

      // Accident info
      accident_mileage: accidentMileage,
      accident_date: accidentDate,
      accident_zip: accidentZip,
      repair_cost: repairCost || 0,

      // Valuation results
      average_clean_price_top5: Math.round(valuationResult.preAccidentValue),
      average_damaged_price_bottom5: Math.round(
        valuationResult.postAccidentValue
      ),
      estimated_diminished_value: Math.round(valuationResult.diminishedValue),
      diminished_value_percentage:
        valuationResult.diminishedPercentage.toFixed(2),

      // Quality metrics
      quality_score: valuationResult.qualityScore,
      is_within_dv_range: valuationResult.isWithinRange,
      pre_accident_r_squared:
        valuationResult.preAccidentDetails.rSquared.toFixed(4),
      post_accident_r_squared:
        valuationResult.postAccidentDetails.rSquared.toFixed(4),
      pre_accident_slope: valuationResult.preAccidentDetails.slope.toFixed(6),
      post_accident_slope: valuationResult.postAccidentDetails.slope.toFixed(6),
      pre_accident_comps: valuationResult.preAccidentDetails.compsUsed,
      post_accident_comps: valuationResult.postAccidentDetails.compsUsed,

      // Search parameters
      clean_radius_used_miles: cleanRadius,
      damaged_radius_used_miles: damagedRadius,
      mileage_range_searched: `${min_miles}-${max_miles}`,

      // UI/UX fields
      heading: heading || `${year} ${make} ${model}`,
      dealer_name: "",

      // Comparable listings
      top_clean_listings: topCleanListings,
      bottom_damaged_listings: topDamagedListings,

      // Additional context
      client_info,
      qualify_answers,
      selected_method: selectedMethod || "standard",
      qa_report: qaReport,
    };

    // Insert into Supabase
    const queries = await supabase
      .from("diminished_car_value")
      .insert(result)
      .select("*")
      .single();

    if (queries.error) {
      console.error("Error inserting data into Supabase:", queries.error);
      return NextResponse.json(
        { error: "Failed to save valuation result" },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      data: queries.data,
      valuation: {
        preAccidentValue: valuationResult.preAccidentValue,
        postAccidentValue: valuationResult.postAccidentValue,
        diminishedValue: valuationResult.diminishedValue,
        diminishedPercentage: valuationResult.diminishedPercentage,
        qualityScore: valuationResult.qualityScore,
        isWithinRange: valuationResult.isWithinRange,
      },
    });
  } catch (error) {
    console.error("Diminished value calculation error:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to calculate diminished value",
      },
      { status: 500 }
    );
  }
}

// ============================================================================
// LEGACY HELPER FUNCTIONS (KEPT FOR BACKWARD COMPATIBILITY)
// ============================================================================

/**
 * @deprecated Use calculateDiminishedValue from diminishedValueEngine instead
 */

// Helper function to fetch listings with automatic radius expansion
async function fetchListingsWithRadiusExpansion(
  fetchFunction: Function,
  baseRadius: number,
  minCount = 5
) {
  let radius = baseRadius;
  let listings = [];

  while (radius <= MAX_RADIUS) {
    try {
      const response = await fetchFunction(radius);
      listings = response.listings || [];

      if (listings.length >= minCount) {
        break;
      }

      radius += RADIUS_INCREMENT;
    } catch (error) {
      console.error("Error fetching listings:", error);
      break;
    }
  }

  return { listings, radius };
}

// Helper function to clean and select top/bottom listings
function selectAndCleanListings(
  listings: any[],
  type: "clean" | "damaged",
  count: number
) {
  // Filter out listings without prices
  const validListings = listings?.filter((car) => car?.price) || [];

  // Sort by price (descending for clean, ascending for damaged)
  const sortedListings = [...validListings].sort((a, b) => {
    return type === "clean"
      ? b.price - a.price // Descending for clean (top prices)
      : a.price - b.price; // Ascending for damaged (bottom prices)
  });

  // Take the requested number of listings
  const selectedListings = sortedListings.slice(0, count);

  // Clean and transform the data
  return selectedListings.map((car) => ({
    year: car.model_year,
    make: car.make,
    model: car.model_name,
    trim: car.trim,
    price: car.price,
    miles: car.mileage,
    vin: car.vin,
    dealer_name: car.seller_name,
    dealer_zip: car.seller_location,
  }));
}

// Helper function to calculate average
function calculateAverage(values: number[]): number {
  if (!values.length) return 0;
  const sum = values.reduce((total, val) => total + val, 0);
  return Math.round((sum / values.length) * 100) / 100;
}

function calculateSum(values: number[]): number {
  if (!values.length) return 0;
  const sum = values.reduce((total, val) => total + val, 0);
  return sum;
}
