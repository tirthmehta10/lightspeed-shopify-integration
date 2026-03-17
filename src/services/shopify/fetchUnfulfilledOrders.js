// src/services/shopify/fetchRecentUnfulfilledOrders.js
const { GraphQLClient, gql } = require('graphql-request');
const dayjs = require('dayjs');

class ShopifyOrderFetcher {
  constructor(shopName, accessToken) {
    this.client = new GraphQLClient(`https://${process.env.SHOPIFY_STORE}/admin/api/2025-01/graphql.json`, {
      headers: { 'X-Shopify-Access-Token': accessToken }
    });
  }

  async fetchUnfulfilledOrders(lastHours = 168) {
    const since = dayjs().subtract(lastHours, 'hour').toISOString();

    const query = gql`
      query FetchUnfulfilledOrders($query: String!, $cursor: String) {
        orders(first: 100, after: $cursor, query: $query) {
          pageInfo {
            hasNextPage
            endCursor
          }
          edges {
            node {
              id
              name
              createdAt
              email
              phone
              lineItems(first: 100) {
                edges {
                  node {
                    title
                    sku
                    quantity
                  }
                }
              }
              shippingAddress {
                name
                address1
                address2
                city
                provinceCode
                zip
                countryCodeV2
                phone
              }
            }
          }
        }
      }
    `;

    const queryString = `financial_status:paid fulfillment_status:unfulfilled created_at:>=${since}`;
    const orders = [];
    let cursor = null;
    let hasNextPage = true;

    while (hasNextPage) {
      const variables = { query: queryString, cursor };
      const response = await this.client.request(query, variables);

      const edges = response.orders.edges;

      for (let edge of edges) {
        const order = edge.node;
        const items = order.lineItems.edges.map(e => ({
          title: e.node.title,
          sku: e.node.sku,
          quantity: e.node.quantity
        }));

        orders.push({
          orderId: order.id,
          orderName: order.name,
          createdAt: order.createdAt,
          customer: {
            email: order.email,
            phone: order.phone || order.shippingAddress?.phone,
            name: order.shippingAddress?.name,
            address: order.shippingAddress
          },
          lineItems: items
        });
      }

      hasNextPage = response.orders.pageInfo.hasNextPage;
      cursor = response.orders.pageInfo.endCursor;
    }

    return orders;
  }
}

module.exports = ShopifyOrderFetcher;
