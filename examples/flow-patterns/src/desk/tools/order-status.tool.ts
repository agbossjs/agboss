import { Tool } from "@agboss/core";
import { OrderLookupDto, OrderStatusDto } from "../dto/order-lookup.dto.js";
import { OrderDeskService } from "../services/order-desk.service.js";

/** Looks an order up. */
@Tool({
  name: "order-status-tool",
  description: "Where an order is",
  effect: "read-only",
  input: OrderLookupDto,
  output: OrderStatusDto,
  deps: [OrderDeskService],
})
export class OrderStatusTool {
  constructor(private readonly orderDeskService: OrderDeskService) {}

  async execute({ orderId }: OrderLookupDto): Promise<OrderStatusDto> {
    return { status: await this.orderDeskService.statusOf(orderId) };
  }
}
