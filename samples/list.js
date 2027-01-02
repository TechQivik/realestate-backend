// Made-up properties that show how each part of the site works. Every picture was drawn for this project.
// Nothing here is a real property, so never add an owner, a phone number or a RERA number.
//
// Photos are files in images/, without ".webp". Prices are in lakh for Sale and rupees a month for Rent, as in the database.
const inside = (look, bedrooms) => [`living-${look}`, `kitchen-${look}`, `bedroom-${look}`, ...(bedrooms > 1 ? [`bedroom2-${look}`] : [])];
const READY = 'Ready to Move', BUILDING = 'Under Construction';

const flat = (listing, title, area, bhk, bathrooms, areaSqft, price, possession, outside, look, panorama, about) =>
  ({ type: 'Flat', listing, title, area, bhk, bathrooms, areaSqft, price, possession, images: [outside, ...inside(look, bhk)], panorama, about });
const villa = (...details) => ({ ...flat(...details), type: 'House/Villa' });
const plot = (listing, title, area, areaSqft, price, number, panorama, about) =>
  ({ type: 'Plot', listing, title, area, bhk: 0, bathrooms: 0, areaSqft, price, possession: READY, images: [`plot-${number}`], panorama, about });
const commercial = (listing, title, area, bathrooms, areaSqft, price, possession, outside, kind, about) =>
  ({ type: 'Commercial', listing, title, area, bhk: 0, bathrooms, areaSqft, price, possession, images: [outside, `${kind}-1`, `${kind}-2`], panorama: `pano-${kind}`, about });

export const SAMPLES = [
  flat('Sale', '1 BHK flat near the lake', 'Velachery, Chennai', 1, 1, 620, 42, READY, 'apt-0', 'a', 'pano-living-a', 'Compact flat with a bright living room, a fitted kitchen and covered parking.'),
  flat('Sale', '2 BHK flat with balcony', 'Porur, Chennai', 2, 2, 1080, 68, READY, 'apt-1', 'b', 'pano-living-b', 'Living and dining in one open space, two bedrooms and a balcony facing the road.'),
  flat('Sale', '3 BHK family flat', 'Saravanampatti, Coimbatore', 3, 3, 1540, 89, BUILDING, 'apt-2', 'c', 'pano-living-c', 'Warm wooden finish, three bedrooms and covered parking on the ground floor.'),
  flat('Sale', '4 BHK corner flat', 'Anna Nagar, Madurai', 4, 4, 2150, 135, READY, 'apt-3', 'a', 'pano-bedroom-a', 'Large corner flat with windows on two sides and wardrobes in the bedrooms.'),
  villa('Sale', '3 BHK villa with garden', 'Sholinganallur, Chennai', 3, 3, 1950, 165, READY, 'villa-0', 'b', 'pano-villa-0', 'Two floors, a front lawn, a covered car porch and an open terrace upstairs.'),
  villa('Sale', '4 BHK villa with car porch', 'Vadavalli, Coimbatore', 4, 4, 2480, 185, READY, 'villa-1', 'c', 'pano-villa-1', 'Independent villa with a garden on both sides of the entrance and a covered car porch.'),
  villa('Sale', '5 BHK independent house', 'Srirangam, Tiruchirappalli', 5, 4, 3100, 210, READY, 'villa-2', 'a', 'pano-living-a', 'Wide house for a large family, with a terrace on the first floor.'),
  villa('Sale', '6 BHK luxury villa', 'East Coast Road, Chennai', 6, 6, 4600, 475, BUILDING, 'villa-3', 'c', 'pano-living-c', 'Six bedrooms on two floors, with a lawn, a palm garden and a wide gate.'),
  plot('Sale', 'Corner house plot', 'Guduvanchery, Chennai', 1800, 38, 0, 'pano-plot-0', 'Levelled plot with boundary stones, beside a tar road with street lights.'),
  plot('Sale', 'Garden plot with coconut trees', 'Pollachi, Coimbatore', 2400, 26, 1, 'pano-plot-1', 'Green plot on a wide road, with a row of coconut trees behind it.'),
  plot('Sale', 'Plot with compound wall', 'Fairlands, Salem', 2000, 31, 2, 'pano-plot-2', 'Walled on three sides and open to the road in front.'),
  commercial('Sale', 'Office floor in a glass building', 'Guindy, Chennai', 4, 3600, 390, READY, 'shops-0', 'office', 'Open office floor with work desks, a glass meeting room and visitor parking in front.'),
  commercial('Sale', 'Shop on the main road', 'Gandhipuram, Coimbatore', 1, 950, 118, READY, 'shops-1', 'shop', 'Ground-floor shop with a full glass front, wall shelves and a billing counter.'),
  flat('Rent', '1 BHK flat for rent', 'Tambaram, Chennai', 1, 1, 560, 12500, READY, 'apt-4', 'c', 'pano-living-c', 'Easy to keep flat for one or two people, with a fitted kitchen.'),
  flat('Rent', '2 BHK flat for rent', 'Peelamedu, Coimbatore', 2, 2, 1020, 18500, READY, 'apt-5', 'a', 'pano-bedroom-a', 'Two bedrooms with wardrobes, an open dining area and covered parking.'),
  flat('Rent', '3 BHK flat for rent', 'Adyar, Chennai', 3, 3, 1480, 42000, READY, 'apt-6', 'b', 'pano-living-b', 'Bright family flat with balconies and a light tiled floor.'),
  { ...flat('Rent', 'Furnished 2 BHK flat', 'KK Nagar, Madurai', 2, 2, 980, 21000, READY, '', 'b', 'pano-living-b', 'Sofa, dining table, beds and wardrobes are included.'), images: inside('b', 2) },
  villa('Rent', '3 BHK house for rent', 'Hasthampatti, Salem', 3, 2, 1750, 24000, READY, 'villa-4', 'a', 'pano-living-a', 'Independent house with a small garden and its own gate.'),
  villa('Rent', '4 BHK villa for rent', 'Neelankarai, Chennai', 4, 4, 2600, 85000, READY, 'villa-5', 'b', 'pano-living-b', 'Villa with a lawn, a terrace and a covered car porch.'),
  villa('Rent', '5 BHK villa for rent', 'RS Puram, Coimbatore', 5, 5, 3300, 72000, READY, 'villa-6', 'c', 'pano-living-c', 'Five bedrooms with a warm wooden finish and a large terrace.'),
  villa('Rent', '6 BHK guest house', 'Lake Road, Kodaikanal', 6, 6, 4100, 120000, READY, 'villa-7', 'a', 'pano-bedroom-a', 'Large house that suits a guest house or company stay.'),
  plot('Rent', 'Open land for lease', 'Oragadam, Chennai', 6000, 30000, 3, 'pano-plot-1', 'Open land beside a wide road, for parking or storage.'),
  commercial('Rent', 'Shop for rent', 'Thillai Nagar, Tiruchirappalli', 1, 720, 38000, READY, 'shops-2', 'shop', 'Glass-front shop with shelves and a billing counter, and parking in front.'),
  commercial('Rent', 'Furnished office for rent', 'Tidel Park Road, Coimbatore', 3, 2400, 96000, READY, 'shops-3', 'office', 'Desks, chairs and a glass meeting room are ready to use.')
];
export const IMAGE_NAMES = [...new Set(SAMPLES.flatMap(s => [...s.images, s.panorama]))];
