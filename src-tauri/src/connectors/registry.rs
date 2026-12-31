//! Lookup helpers over the static catalog.

use super::catalog::{entries, CatalogEntry, Category};

/// Finds a catalog entry by its stable identifier.
pub fn find(id: &str) -> Option<&'static CatalogEntry> {
    entries().iter().find(|entry| entry.id == id)
}

/// Returns the full catalog in display order.
pub fn list() -> &'static [CatalogEntry] {
    entries()
}

/// Returns the entries in one category, in catalog order.
pub fn by_category(category: Category) -> Vec<&'static CatalogEntry> {
    entries()
        .iter()
        .filter(|entry| entry.category == category)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_known_entry() {
        let entry = find("notion").expect("notion missing");
        assert_eq!(entry.name, "Notion");
    }

    #[test]
    fn misses_an_unknown_entry() {
        assert!(find("nope").is_none());
    }

    #[test]
    fn lists_the_whole_catalog() {
        assert_eq!(list().len(), 41);
    }

    #[test]
    fn groups_by_category() {
        assert_eq!(by_category(Category::Productivity).len(), 16);
        assert_eq!(by_category(Category::Communication).len(), 7);
        assert_eq!(by_category(Category::Teams).len(), 3);
        assert_eq!(by_category(Category::Business).len(), 6);
        assert_eq!(by_category(Category::Developer).len(), 9);
    }
}
