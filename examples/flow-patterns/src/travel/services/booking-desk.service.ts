import { Injectable, Port } from "@agboss/core";

/** A booking was refused, or its service did not answer. */
export class BookingFailedError extends Error {
  override name = "BookingFailedError";
}

/** Where a flight booking stands at the airline, found by the key it was sent with. */
export enum FlightBookingState {
  Booked = "booked",
  /** The airline never got it. */
  Missing = "missing",
  /** The airline got it and is still working on it. */
  Processing = "processing",
}

/** What the airline says of a booking looked up by its idempotency key. */
export interface FlightLookup {
  readonly state: FlightBookingState;
  readonly bookingId?: string;
}

/** What books a flight: a call that leaves the system, made once inside `Idempotency.sendOnce`. */
@Port({ effect: "writes-external" })
export abstract class FlightBookingPort {
  abstract bookFlight(
    destination: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<string>;
}

/** What finds a flight booking by its key: a read, so `sendOnce`'s `recovery` may call it. */
@Port({ effect: "reads" })
export abstract class FlightLookupPort {
  abstract findFlight(idempotencyKey: string): Promise<FlightLookup>;
}

/** What books a hotel: the hotel keeps one booking per idempotency key. */
@Port({
  effect: "writes-idempotent",
  reason: "the hotel keeps one booking per Idempotency-Key header",
})
export abstract class HotelBookingPort {
  abstract bookHotel(destination: string, nights: number, idempotencyKey: string): Promise<string>;
}

/** What cancels a booking: the undo of the flight and the hotel, safe to repeat by its key. */
@Port({
  effect: "writes-idempotent",
  reason: "a cancel with the same Idempotency-Key header is answered as the first was",
})
export abstract class BookingCancelPort {
  abstract cancelFlight(bookingId: string, idempotencyKey: string): Promise<void>;
  abstract cancelHotel(bookingId: string, idempotencyKey: string): Promise<void>;
}

/**
 * The airline and the hotel (a service: the I/O); every call carries the step's idempotency key.
 * One class, four ports: each action sees only what its port says (#1459).
 */
@Injectable({
  effect: "writes-external",
  injectAs: [FlightBookingPort, FlightLookupPort, HotelBookingPort, BookingCancelPort],
})
export class BookingDeskService {
  /** Books under `idempotencyKey`; `signal` (the call's) ends the request when the step stops. */
  bookFlight(destination: string, idempotencyKey: string, signal?: AbortSignal): Promise<string> {
    const url = "https://travel.example.com/flights";
    return this.#post(url, idempotencyKey, { destination }, signal);
  }

  /** The booking made with `idempotencyKey`, as the airline knows it (its lookup by key). */
  async findFlight(idempotencyKey: string): Promise<FlightLookup> {
    const url = `https://travel.example.com/flights?idempotencyKey=${encodeURIComponent(idempotencyKey)}`;
    const response: Response = await fetch(url);
    if (response.status === 404) return { state: FlightBookingState.Missing };
    if (!response.ok) throw new BookingFailedError(`${url} answered ${String(response.status)}`);
    return (await response.json()) as FlightLookup;
  }

  async cancelFlight(bookingId: string, idempotencyKey: string): Promise<void> {
    await this.#post(`https://travel.example.com/flights/${bookingId}/cancel`, idempotencyKey, {});
  }

  bookHotel(destination: string, nights: number, idempotencyKey: string): Promise<string> {
    const body = { destination, nights };
    return this.#post("https://travel.example.com/hotels", idempotencyKey, body);
  }

  async cancelHotel(bookingId: string, idempotencyKey: string): Promise<void> {
    await this.#post(`https://travel.example.com/hotels/${bookingId}/cancel`, idempotencyKey, {});
  }

  async #post(
    url: string,
    idempotencyKey: string,
    body: object,
    signal?: AbortSignal,
  ): Promise<string> {
    const response: Response = await fetch(url, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw new BookingFailedError(`${url} answered ${String(response.status)}`);
    const answer = (await response.json()) as { readonly id: string };
    return answer.id;
  }
}
